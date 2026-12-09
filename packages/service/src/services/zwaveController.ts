import { FastifyInstance } from 'fastify';
import nodePath from 'node:path';
import { randomBytes } from 'node:crypto';
import fse from 'fs-extra';
import {
    Driver,
    InclusionStrategy,
    SetValueStatus,
    ZWaveNode
} from 'zwave-js';
import { CommandClasses, NodeStatus, SecurityClass } from '@zwave-js/core';
import {
    DeviceType,
    DeviceStatus,
    IDeviceInfo,
    IDeviceStateEvent,
    IDevicePower,
    IDeviceLink,
    IDeviceBattery,
    IHealthCheckResult,
    IDeviceConfigParam,
    ISetConfigParamRequest,
    IRebuildRoutesStatus,
    IConfigDbStatus,
    InclusionStrategyOption
} from '../models/index.js';
import { exMessage } from '../utils/index.js';

export const ControllerName = 'zwaveController';

const SecurityKeysFileName = 'securityKeys.json';
const CacheDirName = 'cache';
// Writable dir for device-config-DB updates pulled via Driver.installConfigUpdate();
// on the storage volume so an updated device database survives restarts.
const ConfigDirName = 'config';

// Z-Wave Multilevel Switch values are 0-99 (0 = off, 99 = full brightness)
const ZWaveMaxLevel = 99;

// The subset of a zwave-js Configuration value ID + ConfigurationMetadata we read.
// Kept structural so the mapping helper is testable without a live driver.
interface IConfigValueId {
    property: number;
    propertyKey?: number | string;
}
interface IConfigMetadata {
    label?: string;
    description?: string;
    min?: number;
    max?: number;
    default?: number;
    unit?: string;
    states?: Record<number, string>;
    allowManualEntry?: boolean;
    writeable?: boolean;
    isAdvanced?: boolean;
}

// Raw telemetry for one node, as the driver has accumulated it. Deliberately flat and
// driver-shaped: the health service turns this into a verdict, this just reports.
export interface INodeTelemetry {
    nodeId: number;
    name: string;
    status: DeviceStatus;
    // Battery devices sleep, so silence from them is normal and must not count against
    // the network's health (nor should the sweep wake them)
    canSleep: boolean;
    commandsTX: number;
    commandsRX: number;
    commandsDroppedTX: number;
    commandsDroppedRX: number;
    timeoutResponse: number;
    rtt?: number;
    rssi?: number;
    hops?: number;
    dataRate?: number;
    lastSeen?: string;
}

export interface IControllerTelemetry {
    messagesTX: number;
    messagesRX: number;
    messagesDroppedRX: number;
    messagesDroppedTX: number;
    NAK: number;
    CAN: number;
    timeoutACK: number;
    timeoutResponse: number;
    timeoutCallback: number;
    // Ambient RF noise per channel; `current` far above `average` means interference
    noise?: {
        channels: { current: number; average: number }[];
    };
}

export interface INetworkTelemetry {
    controller: IControllerTelemetry;
    nodes: INodeTelemetry[];
}

// Map zwave-js's ProtocolDataRate enum to kbps. Anything below 100k on a mains-powered
// device usually means it fell back to a slower, less reliable route.
function dataRateKbps(rate: number | undefined): number | undefined {
    switch (rate) {
        case 1: {
            return 9.6;
        }
        case 2: {
            return 40;
        }
        case 3:
        case 4: {
            return 100;
        }
        default: {
            return undefined;
        }
    }
}

// Real RSSI values are negative dBm; 125-127 are error/"not available" sentinels
function usableRssi(rssi: number | undefined): number | undefined {
    return typeof rssi === 'number' && rssi < 0 ? rssi : undefined;
}

// Format a raw Manufacturer Specific CC id as 4-digit hex (e.g. 0x0063), or undefined.
export function toHexId(id: number | undefined): string | undefined {
    return typeof id === 'number' ? `0x${id.toString(16).padStart(4, '0')}` : undefined;
}

// Summarize a route-rebuild progress map (nodeId -> "pending"|"done"|"failed"|
// "skipped") into the API status shape. Pure so it can be unit-tested.
export function summarizeRebuildProgress(progress: ReadonlyMap<number, string> | undefined, active: boolean): IRebuildRoutesStatus {
    const values = progress ? [...progress.values()] : [];

    return {
        active,
        total: values.length,
        done: values.filter(s => s === 'done').length,
        failed: values.filter(s => s === 'failed').length,
        skipped: values.filter(s => s === 'skipped').length,
        pending: values.filter(s => s === 'pending').length
    };
}

// Map a Configuration value's ID + metadata + current value to the API shape. Pure so
// it can be unit-tested against sample metadata (no hardware). Per zwave-js: when
// `states` are defined, `allowManualEntry` defaults to false (choose from options).
export function describeConfigParam(valueId: IConfigValueId, metadata: IConfigMetadata | undefined, value: unknown): IDeviceConfigParam {
    const parameter = valueId.property;
    const bitmask = typeof valueId.propertyKey === 'number' ? valueId.propertyKey : undefined;
    const states = metadata?.states;
    const options = states
        ? Object.entries(states).map(([v, label]) => ({ value: Number(v), label }))
        : undefined;

    return {
        parameter,
        ...(bitmask === undefined ? {} : { bitmask }),
        label: metadata?.label ?? `Parameter ${parameter}`,
        ...(metadata?.description ? { description: metadata.description } : {}),
        ...(typeof value === 'number' ? { value } : {}),
        ...(typeof metadata?.min === 'number' ? { min: metadata.min } : {}),
        ...(typeof metadata?.max === 'number' ? { max: metadata.max } : {}),
        ...(typeof metadata?.default === 'number' ? { default: metadata.default } : {}),
        ...(metadata?.unit ? { unit: metadata.unit } : {}),
        ...(options ? { options } : {}),
        allowManualEntry: metadata?.allowManualEntry ?? !states,
        readOnly: metadata?.writeable === false,
        ...(metadata?.isAdvanced ? { advanced: true } : {})
    };
}

interface ISecurityKeys {
    S0_Legacy: string;
    S2_Unauthenticated: string;
    S2_Authenticated: string;
    S2_AccessControl: string;
    LR_S2_Authenticated: string;
    LR_S2_AccessControl: string;
}

export class ZWaveController {
    public static async createController(server: FastifyInstance): Promise<ZWaveController> {
        const storagePath = server.config.env.zwaveStorage;
        const serialPort = server.config.env.zwaveSerialPort;

        server.log.info({ tags: [ControllerName] }, `Creating Z-Wave controller on serial port ${serialPort}`);

        const keys = await this.loadOrCreateKeys(server, storagePath);

        // Ensure the external device-config dir exists before the driver starts, so a
        // fresh install (empty dir) doesn't trip driver startup
        await fse.ensureDir(nodePath.resolve(storagePath, ConfigDirName));

        const controller = new ZWaveController(server, serialPort, storagePath, keys);

        await controller.init();

        return controller;
    }

    private static async loadOrCreateKeys(server: FastifyInstance, storagePath: string): Promise<ISecurityKeys> {
        const keysPath = nodePath.resolve(storagePath, SecurityKeysFileName);

        // Allow explicit overrides via environment variables
        const envKeys: Partial<ISecurityKeys> = {
            S0_Legacy: process.env.ZWAVE_S0_LEGACY_KEY,
            S2_Unauthenticated: process.env.ZWAVE_S2_UNAUTHENTICATED_KEY,
            S2_Authenticated: process.env.ZWAVE_S2_AUTHENTICATED_KEY,
            S2_AccessControl: process.env.ZWAVE_S2_ACCESS_CONTROL_KEY,
            LR_S2_Authenticated: process.env.ZWAVE_LR_S2_AUTHENTICATED_KEY,
            LR_S2_AccessControl: process.env.ZWAVE_LR_S2_ACCESS_CONTROL_KEY
        };

        let keys: ISecurityKeys;

        if (await fse.pathExists(keysPath)) {
            keys = await fse.readJson(keysPath) as ISecurityKeys;

            server.log.info({ tags: [ControllerName] }, `Loaded Z-Wave security keys from ${keysPath}`);
        }
        else {
            keys = {
                S0_Legacy: randomBytes(16).toString('hex'),
                S2_Unauthenticated: randomBytes(16).toString('hex'),
                S2_Authenticated: randomBytes(16).toString('hex'),
                S2_AccessControl: randomBytes(16).toString('hex'),
                LR_S2_Authenticated: randomBytes(16).toString('hex'),
                LR_S2_AccessControl: randomBytes(16).toString('hex')
            };

            await fse.writeJson(keysPath, keys, { spaces: 4, mode: 0o600 });

            server.log.info({ tags: [ControllerName] }, `Generated new Z-Wave security keys and saved them to ${keysPath}`);
        }

        // Environment overrides take precedence over persisted/generated values
        for (const key of Object.keys(keys) as (keyof ISecurityKeys)[]) {
            const override = envKeys[key];
            if (override) {
                keys[key] = override;
            }
        }

        return keys;
    }

    private server: FastifyInstance;
    private serialPort: string;
    private storagePath: string;
    private keys: ISecurityKeys;
    private driver: Driver;
    private ready: boolean;
    private pendingInclusionPin: string | undefined;
    private lastRebuildResult: ReadonlyMap<number, string> | undefined;

    // Who is told when a switch or dimmer changes, and the last state told
    // for each node so a repeated report is told once
    private readonly deviceStateListeners = new Set<(event: IDeviceStateEvent) => void>();
    private readonly lastDeviceStates = new Map<number, string>();

    constructor(server: FastifyInstance, serialPort: string, storagePath: string, keys: ISecurityKeys) {
        this.server = server;
        this.serialPort = serialPort;
        this.storagePath = storagePath;
        this.keys = keys;
        this.ready = false;
        this.pendingInclusionPin = undefined;
        this.lastRebuildResult = undefined;

        this.driver = new Driver(this.serialPort, {
            securityKeys: {
                S0_Legacy: Buffer.from(this.keys.S0_Legacy, 'hex'),
                S2_Unauthenticated: Buffer.from(this.keys.S2_Unauthenticated, 'hex'),
                S2_Authenticated: Buffer.from(this.keys.S2_Authenticated, 'hex'),
                S2_AccessControl: Buffer.from(this.keys.S2_AccessControl, 'hex')
            },
            securityKeysLongRange: {
                S2_Authenticated: Buffer.from(this.keys.LR_S2_Authenticated, 'hex'),
                S2_AccessControl: Buffer.from(this.keys.LR_S2_AccessControl, 'hex')
            },
            storage: {
                cacheDir: nodePath.resolve(this.storagePath, CacheDirName),
                // Enables Driver.installConfigUpdate() to refresh the device database
                // (adds/updates named config params for devices) without a lib bump
                deviceConfigExternalDir: nodePath.resolve(this.storagePath, ConfigDirName)
            },
            inclusionUserCallbacks: {
                // zwave-js's signatures demand promise-returning callbacks, and
                // neither of these has anything to await.
                // eslint-disable-next-line @typescript-eslint/require-await
                grantSecurityClasses: async requested => requested,
                // eslint-disable-next-line @typescript-eslint/require-await
                validateDSKAndEnterPIN: async _dsk => this.pendingInclusionPin ?? '',
                abort: () => {
                    this.server.log.warn({ tags: [ControllerName] }, `Secure inclusion aborted`);
                }
            },
            logConfig: {
                enabled: true,
                level: 'info'
            }
        });
    }

    public async init(): Promise<void> {
        this.driver.on('error', (err) => {
            this.server.log.error({ tags: [ControllerName] }, `Driver error: ${exMessage(err)}`);
        });

        this.driver.once('driver ready', () => {
            this.server.log.info({ tags: [ControllerName] }, `Driver ready - home id: ${this.driver.controller.homeId?.toString(16)}`);

            this.wireControllerEvents();

            for (const node of this.driver.controller.nodes.values()) {
                this.wireNodeEvents(node);
            }

            this.ready = true;
        });

        try {
            await this.driver.start();

            this.server.log.info({ tags: [ControllerName] }, `Driver started, waiting for controller interview to complete...`);
        }
        catch (ex) {
            throw new Error(`Failed to start Z-Wave driver on ${this.serialPort}: ${exMessage(ex)}`, { cause: ex });
        }
    }

    public async destroy(): Promise<void> {
        try {
            await this.driver.destroy();
        }
        catch (ex) {
            this.server.log.error({ tags: [ControllerName] }, `Error destroying driver: ${exMessage(ex)}`);
        }
    }

    public isReady(): boolean {
        return this.ready;
    }

    // Calls the listener whenever a switch or dimmer's cached on/off state or
    // level changes, whatever changed it: a command sent from here, a report
    // from the device, a verification poll. Returns the way to stop.
    public onDeviceState(listener: (event: IDeviceStateEvent) => void): () => void {
        this.deviceStateListeners.add(listener);

        return () => {
            this.deviceStateListeners.delete(listener);
        };
    }

    //
    // Inclusion / Exclusion
    //
    public async beginInclusion(strategyOption?: InclusionStrategyOption, pin?: string, secure?: boolean): Promise<boolean> {
        this.assertReady();

        this.pendingInclusionPin = pin;

        // An explicit `secure: false` forces insecure inclusion regardless of `strategy`
        const strategy = secure === false
            ? InclusionStrategy.Insecure
            : this.mapInclusionStrategy(strategyOption);

        this.server.log.info({ tags: [ControllerName] }, `Beginning inclusion with strategy ${InclusionStrategy[strategy]}`);

        return this.driver.controller.beginInclusion({ strategy });
    }

    public async stopInclusion(): Promise<boolean> {
        this.assertReady();

        this.pendingInclusionPin = undefined;

        this.server.log.info({ tags: [ControllerName] }, `Stopping inclusion`);

        return this.driver.controller.stopInclusion();
    }

    public async beginExclusion(): Promise<boolean> {
        this.assertReady();

        this.server.log.info({ tags: [ControllerName] }, `Beginning exclusion`);

        return this.driver.controller.beginExclusion();
    }

    public async stopExclusion(): Promise<boolean> {
        this.assertReady();

        this.server.log.info({ tags: [ControllerName] }, `Stopping exclusion`);

        return this.driver.controller.stopExclusion();
    }

    //
    // Devices
    //
    public listDevices(): IDeviceInfo[] {
        this.assertReady();

        const devices: IDeviceInfo[] = [];

        for (const node of this.driver.controller.nodes.values()) {
            // Skip the controller node itself
            if (node.isControllerNode) {
                continue;
            }

            devices.push(this.describeNode(node));
        }

        return devices;
    }

    public getDevice(nodeId: number): IDeviceInfo {
        this.assertReady();

        return this.describeNode(this.getNode(nodeId));
    }

    // The device as it is now: asks it for its switch state first, then describes it.
    // `getDevice` answers from the driver's cache, which is right after a command sent
    // through this service and after a wall press on a device that reports by itself;
    // a device that never volunteers a report (older non-Plus switches) is stale there
    // until something asks it. This costs one radio exchange, and throws when the
    // device does not answer, so the caller never mistakes a cached value for a fresh one.
    public async readDevice(nodeId: number): Promise<IDeviceInfo> {
        this.assertReady();

        const node = this.getNode(nodeId);
        const commandClass = this.deviceType(node) === DeviceType.Dimmer
            ? CommandClasses['Multilevel Switch']
            : CommandClasses['Binary Switch'];

        if (node.supportsCC(commandClass)) {
            const value = await node.pollValue({ commandClass, property: 'currentValue' });
            if (value === undefined) {
                throw new Error(`Device ${nodeId} did not report its state`);
            }
        }

        return this.describeNode(node);
    }

    public async setDevicePower(nodeId: number, on: boolean): Promise<void> {
        this.assertReady();

        const node = this.getNode(nodeId);
        const type = this.deviceType(node);

        if (type === DeviceType.Dimmer) {
            await this.setSwitchValue(node, CommandClasses['Multilevel Switch'], on ? ZWaveMaxLevel : 0);
        }
        else if (type === DeviceType.Switch) {
            await this.setSwitchValue(node, CommandClasses['Binary Switch'], on);
        }
        else {
            throw new Error(`Device ${nodeId} is not a controllable switch or dimmer`);
        }
    }

    public async setDeviceLevel(nodeId: number, level: number): Promise<void> {
        this.assertReady();

        const node = this.getNode(nodeId);
        const type = this.deviceType(node);

        if (type !== DeviceType.Dimmer) {
            throw new Error(`Device ${nodeId} is not a dimmer and cannot accept a dim level`);
        }

        await this.setSwitchValue(node, CommandClasses['Multilevel Switch'], this.toZWaveLevel(level));
    }

    // Rename a device. zwave-js stores node.name in the network cache (it is not
    // written to the device), so it persists across restarts with the storage volume.
    // An empty/whitespace name clears it, and callers fall back to "Node <id>".
    public setDeviceName(nodeId: number, name: string): IDeviceInfo {
        this.assertReady();

        const node = this.getNode(nodeId);

        node.name = name.trim();

        this.server.log.info({ tags: [ControllerName] }, `Renamed device ${nodeId} to '${node.name}'`);

        return this.describeNode(node);
    }

    // On-demand lifeline health check. This actively pings the device (a few rounds),
    // so it is a deliberate action rather than something polled. Returns an overall
    // rating plus the underlying latency/signal so a weak node can be spotted.
    public async checkDeviceHealth(nodeId: number, rounds = 3): Promise<IHealthCheckResult> {
        this.assertReady();

        const node = this.getNode(nodeId);

        this.server.log.info({ tags: [ControllerName] }, `Running lifeline health check for device ${nodeId} (${rounds} rounds)`);

        const summary = await node.checkLifelineHealth(rounds);
        const results = summary.results ?? [];

        const latencies = results.map(result => result.latency).filter((value): value is number => typeof value === 'number');
        const failedPings = results.reduce((total, result) => total + (result.failedPingsNode ?? 0), 0);
        const lastResult = results.at(-1);

        // rssi is not on every zwave-js version's result shape; read it defensively
        const rssiValues = results
            .map(result => (result as { rssi?: number }).rssi)
            .filter((value): value is number => typeof value === 'number' && value < 0);

        return {
            rating: summary.rating,
            summary: this.healthRatingText(summary.rating),
            latencyMs: latencies.length > 0 ? Math.max(...latencies) : undefined,
            failedPings,
            numNeighbors: lastResult?.numNeighbors,
            rssi: rssiValues.length > 0 ? Math.max(...rssiValues) : undefined
        };
    }

    //
    // Configuration parameters (Configuration CC)
    //
    public listConfigParams(nodeId: number): IDeviceConfigParam[] {
        this.assertReady();

        const node = this.getNode(nodeId);
        if (!node.supportsCC(CommandClasses.Configuration)) {
            return [];
        }

        const params: IDeviceConfigParam[] = [];

        for (const valueId of node.getDefinedValueIDs()) {
            if (valueId.commandClass !== CommandClasses.Configuration || typeof valueId.property !== 'number') {
                continue;
            }

            const metadata = node.getValueMetadata(valueId) as IConfigMetadata | undefined;
            params.push(describeConfigParam(valueId as IConfigValueId, metadata, node.getValue(valueId)));
        }

        params.sort((a, b) => a.parameter - b.parameter || (a.bitmask ?? 0) - (b.bitmask ?? 0));

        return params;
    }

    public async setConfigParam(nodeId: number, request: ISetConfigParamRequest): Promise<IDeviceConfigParam> {
        this.assertReady();

        const node = this.getNode(nodeId);
        if (!node.supportsCC(CommandClasses.Configuration)) {
            throw new Error(`Device ${nodeId} does not support configuration parameters`);
        }

        const valueId = {
            commandClass: CommandClasses.Configuration,
            property: request.parameter,
            ...(request.bitmask === undefined ? {} : { propertyKey: request.bitmask })
        };

        const metadata = node.getValueMetadata(valueId) as IConfigMetadata | undefined;
        if (!metadata) {
            throw new Error(`Parameter ${request.parameter} is not a known configuration parameter for device ${nodeId}`);
        }
        if (metadata.writeable === false) {
            throw new Error(`Parameter ${request.parameter} is read-only`);
        }

        const result = await node.setValue(valueId, request.value);

        // Working / Success / SuccessUnsupervised all mean the device accepted it; any
        // other status is a failure (and carries a human-readable message).
        const accepted = result.status === SetValueStatus.Success
            || result.status === SetValueStatus.SuccessUnsupervised
            || result.status === SetValueStatus.Working;
        if (!accepted) {
            throw new Error(`Device ${nodeId} did not accept parameter ${request.parameter}: ${result.message ?? SetValueStatus[result.status]}`);
        }

        return describeConfigParam(valueId, node.getValueMetadata(valueId) as IConfigMetadata | undefined, node.getValue(valueId));
    }

    //
    // Mesh maintenance (re-interview + route rebuild)
    //

    // Re-run a node's interview. Runs in the background because it can take a while
    // (and longer on a weak link); the node goes un-ready and back, and the device
    // list picks up the refreshed manufacturer/product/config on its next poll.
    public refreshDevice(nodeId: number): void {
        this.assertReady();

        const node = this.getNode(nodeId);

        this.server.log.info({ tags: [ControllerName] }, `Re-interviewing device ${nodeId}`);

        void node.refreshInfo().catch((ex) => {
            this.server.log.error({ tags: [ControllerName] }, `Re-interview of device ${nodeId} failed: ${exMessage(ex)}`);
        });
    }

    // Rebuild a single node's routes (bounded; returns success/failure).
    public async rebuildDeviceRoutes(nodeId: number): Promise<boolean> {
        this.assertReady();

        this.getNode(nodeId);

        this.server.log.info({ tags: [ControllerName] }, `Rebuilding routes for device ${nodeId}`);

        return this.driver.controller.rebuildNodeRoutes(nodeId);
    }

    // Start a network-wide route rebuild (long-running; sequenced by zwave-js). Returns
    // whether it started (false if one is already running).
    public beginRebuildRoutes(): boolean {
        this.assertReady();

        const started = this.driver.controller.beginRebuildingRoutes();
        if (started) {
            this.lastRebuildResult = undefined;
            this.server.log.info({ tags: [ControllerName] }, `Network route rebuild started`);
        }

        return started;
    }

    public stopRebuildRoutes(): boolean {
        this.assertReady();

        return this.driver.controller.stopRebuildingRoutes();
    }

    public getRebuildRoutesStatus(): IRebuildRoutesStatus {
        const controller = this.driver.controller;
        const active = controller.isRebuildingRoutes;

        // While active, report live progress; once done, the last completed result.
        return summarizeRebuildProgress(active ? controller.rebuildRoutesProgress : this.lastRebuildResult, active);
    }

    //
    // Device-config database (refresh named device parameters without a lib bump)
    //
    public async checkConfigDbUpdate(): Promise<IConfigDbStatus> {
        this.assertReady();

        const version = await this.driver.checkForConfigUpdates();

        return { updateAvailable: version !== undefined, version };
    }

    public async installConfigDbUpdate(): Promise<boolean> {
        this.assertReady();

        this.server.log.info({ tags: [ControllerName] }, `Installing device-config database update`);

        return this.driver.installConfigUpdate();
    }

    //
    // Telemetry for the health service
    //
    public getNetworkTelemetry(): INetworkTelemetry {
        this.assertReady();

        const stats = this.driver.controller.statistics;
        const background = stats.backgroundRSSI;

        const channels = [background?.channel0, background?.channel1, background?.channel2, background?.channel3]
            .filter((channel): channel is { average: number; current: number } => channel !== undefined)
            .map(channel => ({ current: channel.current, average: channel.average }))
            .filter(channel => channel.current < 0);

        const controller: IControllerTelemetry = {
            messagesTX: stats.messagesTX,
            messagesRX: stats.messagesRX,
            messagesDroppedRX: stats.messagesDroppedRX,
            messagesDroppedTX: stats.messagesDroppedTX,
            NAK: stats.NAK,
            CAN: stats.CAN,
            timeoutACK: stats.timeoutACK,
            timeoutResponse: stats.timeoutResponse,
            timeoutCallback: stats.timeoutCallback,
            ...(channels.length > 0 ? { noise: { channels } } : {})
        };

        const nodes = [...this.driver.controller.nodes.values()]
            // The controller itself is node 1 and has no link to measure
            .filter(node => node.id !== this.driver.controller.ownNodeId)
            .map(node => this.describeTelemetry(node));

        return { controller, nodes };
    }

    // Ping a node to refresh its statistics. Used by the health sweep so idle devices
    // still produce readings; zwave-js updates rtt/rssi/lastSeen as a side effect.
    public async pingNode(nodeId: number): Promise<boolean> {
        this.assertReady();

        return this.getNode(nodeId).ping();
    }

    //
    // Internal helpers
    //
    // Drive a switch through `node.setValue` on targetValue rather than the CC API's
    // `set()`. Both send the same command, but setValue runs zwave-js's value hooks:
    // it optimistically updates the cached `currentValue` and schedules a verification
    // poll (which an unsolicited report from the device cancels). `describeNode` reads
    // that cached value, so with the CC API a device that never volunteers a report —
    // common on older non-Plus switches — stayed "on" in GET /devices long after it was
    // switched off.
    private async setSwitchValue(node: ZWaveNode, commandClass: CommandClasses, value: number | boolean): Promise<void> {
        const result = await node.setValue({ commandClass, property: 'targetValue' }, value);

        // Working = the device accepted it and is transitioning (e.g. a dimmer ramping)
        const accepted = result.status === SetValueStatus.Success
            || result.status === SetValueStatus.SuccessUnsupervised
            || result.status === SetValueStatus.Working;

        if (!accepted) {
            throw new Error(`Device ${node.id} did not accept the command: ${result.message ?? SetValueStatus[result.status]}`);
        }
    }

    private healthRatingText(rating: number): string {
        if (rating >= 9) {
            return 'Excellent';
        }
        if (rating >= 7) {
            return 'Good';
        }
        if (rating >= 5) {
            return 'Acceptable';
        }
        if (rating >= 3) {
            return 'Poor — consider a repeater or moving the device';
        }

        return 'Very poor — the device is barely reachable';
    }

    private describeTelemetry(node: ZWaveNode): INodeTelemetry {
        const stats = node.statistics;

        const telemetry: INodeTelemetry = {
            nodeId: node.id,
            // An unnamed device falls back to "Node <id>" (an empty name is not a name)
            name: node.name && node.name.length > 0 ? node.name : `Node ${node.id}`,
            status: this.mapNodeStatus(node.status),
            canSleep: node.canSleep === true,
            commandsTX: stats.commandsTX,
            commandsRX: stats.commandsRX,
            commandsDroppedTX: stats.commandsDroppedTX,
            commandsDroppedRX: stats.commandsDroppedRX,
            timeoutResponse: stats.timeoutResponse
        };

        if (typeof stats.rtt === 'number') {
            telemetry.rtt = stats.rtt;
        }

        const rssi = usableRssi(stats.rssi) ?? usableRssi(stats.lwr?.rssi);
        if (rssi !== undefined) {
            telemetry.rssi = rssi;
        }

        if (stats.lwr?.repeaters) {
            telemetry.hops = stats.lwr.repeaters.length;
        }

        const dataRate = dataRateKbps(stats.lwr?.protocolDataRate);
        if (dataRate !== undefined) {
            telemetry.dataRate = dataRate;
        }

        if (stats.lastSeen) {
            telemetry.lastSeen = new Date(stats.lastSeen).toISOString();
        }

        return telemetry;
    }

    private assertReady(): void {
        if (!this.ready) {
            throw new Error(`The Z-Wave controller is not ready yet`);
        }
    }

    private getNode(nodeId: number): ZWaveNode {
        const node = this.driver.controller.nodes.get(nodeId);
        if (!node) {
            throw new Error(`No device found with nodeId ${nodeId}`);
        }

        return node;
    }

    private deviceType(node: ZWaveNode): DeviceType {
        if (node.supportsCC(CommandClasses['Multilevel Switch'])) {
            return DeviceType.Dimmer;
        }

        if (node.supportsCC(CommandClasses['Binary Switch'])) {
            return DeviceType.Switch;
        }

        return DeviceType.Unknown;
    }

    private describeNode(node: ZWaveNode): IDeviceInfo {
        const type = this.deviceType(node);

        const info: IDeviceInfo = {
            nodeId: node.id,
            name: node.name ?? '',
            location: node.location ?? '',
            type,
            status: this.mapNodeStatus(node.status),
            ready: node.ready,
            manufacturer: node.deviceConfig?.manufacturer,
            product: node.deviceConfig?.label,
            manufacturerId: toHexId(node.manufacturerId),
            productType: toHexId(node.productType),
            productId: toHexId(node.productId)
        };

        if (type === DeviceType.Dimmer) {
            const level = node.getValue({ commandClass: CommandClasses['Multilevel Switch'], property: 'currentValue' }) as number | undefined;
            if (level !== undefined) {
                info.level = this.fromZWaveLevel(level);
                info.on = level > 0;
            }

            const target = node.getValue({ commandClass: CommandClasses['Multilevel Switch'], property: 'targetValue' }) as number | undefined;
            if (target !== undefined) {
                info.targetLevel = this.fromZWaveLevel(target);
            }
        }
        else if (type === DeviceType.Switch) {
            const on = node.getValue({ commandClass: CommandClasses['Binary Switch'], property: 'currentValue' }) as boolean | undefined;
            if (on !== undefined) {
                info.on = on;
            }
        }

        // Everything below is capability-gated: only present if the device reports it.
        // First-gen (non-Plus) devices in particular will populate few of these.
        const firmwareVersion = node.firmwareVersion;
        if (firmwareVersion) {
            info.firmwareVersion = firmwareVersion;
        }

        const securityClass = this.securityClassLabel(node.getHighestSecurityClass());
        if (securityClass) {
            info.securityClass = securityClass;
        }

        const power = this.readPower(node);
        if (power) {
            info.power = power;
        }

        const link = this.readLink(node);
        if (link) {
            info.link = link;
        }

        const battery = this.readBattery(node);
        if (battery) {
            info.battery = battery;
        }

        return info;
    }

    // Energy metering (Meter CC). Meter value IDs encode their scale in the propertyKey,
    // so read the unit from each value's metadata rather than guessing propertyKeys.
    private readPower(node: ZWaveNode): IDevicePower | undefined {
        if (!node.supportsCC(CommandClasses.Meter)) {
            return undefined;
        }

        const power: IDevicePower = {};
        let found = false;

        for (const valueId of node.getDefinedValueIDs()) {
            if (valueId.commandClass !== CommandClasses.Meter || valueId.property !== 'value') {
                continue;
            }

            const value = node.getValue(valueId);
            if (typeof value !== 'number') {
                continue;
            }

            const unit = (node.getValueMetadata(valueId) as { unit?: string }).unit;
            switch (unit) {
                case 'W': {
                    power.watts = value;
                    found = true;
                    break;
                }
                case 'kWh': {
                    power.kWh = value;
                    found = true;
                    break;
                }
                case 'V': {
                    power.volts = value;
                    found = true;
                    break;
                }
                case 'A': {
                    power.amps = value;
                    found = true;
                    break;
                }

                default: {
                    break;
                }
            }
        }

        return found ? power : undefined;
    }

    private readLink(node: ZWaveNode): IDeviceLink | undefined {
        const stats = node.statistics;
        const link: IDeviceLink = {};

        if (node.lastSeen) {
            link.lastSeen = node.lastSeen.toISOString();
        }
        if (typeof stats.rtt === 'number') {
            link.rtt = stats.rtt;
        }

        // Real RSSI values are negative dBm; 125-127 are error/"not available" sentinels
        const rssi = stats.rssi ?? stats.lwr?.rssi;
        if (typeof rssi === 'number' && rssi < 0) {
            link.rssi = rssi;
        }
        if (stats.lwr?.repeaters) {
            link.hops = stats.lwr.repeaters.length;
        }

        return Object.keys(link).length > 0 ? link : undefined;
    }

    private readBattery(node: ZWaveNode): IDeviceBattery | undefined {
        if (!node.supportsCC(CommandClasses.Battery)) {
            return undefined;
        }

        const battery: IDeviceBattery = {};

        const level = node.getValue({ commandClass: CommandClasses.Battery, property: 'level' }) as number | undefined;
        if (typeof level === 'number') {
            battery.level = level;
        }

        const isLow = node.getValue({ commandClass: CommandClasses.Battery, property: 'isLow' }) as boolean | undefined;
        if (typeof isLow === 'boolean') {
            battery.isLow = isLow;
        }

        return Object.keys(battery).length > 0 ? battery : undefined;
    }

    private securityClassLabel(securityClass: SecurityClass | undefined): string | undefined {
        switch (securityClass) {
            case SecurityClass.None: {
                return 'None (insecure)';
            }
            case SecurityClass.S2_Unauthenticated: {
                return 'S2 Unauthenticated';
            }
            case SecurityClass.S2_Authenticated: {
                return 'S2 Authenticated';
            }
            case SecurityClass.S2_AccessControl: {
                return 'S2 Access Control';
            }
            case SecurityClass.S0_Legacy: {
                return 'S0 Legacy';
            }

            default: {
                return undefined;
            }
        }
    }

    private mapNodeStatus(status: NodeStatus): DeviceStatus {
        switch (status) {
            case NodeStatus.Asleep: {
                return DeviceStatus.Asleep;
            }

            case NodeStatus.Awake: {
                return DeviceStatus.Awake;
            }

            case NodeStatus.Dead: {
                return DeviceStatus.Dead;
            }

            case NodeStatus.Alive: {
                return DeviceStatus.Alive;
            }

            default: {
                return DeviceStatus.Unknown;
            }
        }
    }

    private mapInclusionStrategy(strategyOption?: InclusionStrategyOption): InclusionStrategy.Default | InclusionStrategy.Insecure | InclusionStrategy.Security_S0 | InclusionStrategy.Security_S2 {
        switch (strategyOption) {
            case InclusionStrategyOption.Insecure: {
                return InclusionStrategy.Insecure;
            }

            case InclusionStrategyOption.Security_S2: {
                return InclusionStrategy.Security_S2;
            }

            case InclusionStrategyOption.Security_S0: {
                return InclusionStrategy.Security_S0;
            }

            // Default and SmartStart both land here, as does anything unrecognised
            default: {
                return InclusionStrategy.Default;
            }
        }
    }

    private toZWaveLevel(level: number): number {
        const clamped = Math.max(0, Math.min(100, Math.round(level)));

        return Math.round((clamped * ZWaveMaxLevel) / 100);
    }

    private fromZWaveLevel(level: number): number {
        const clamped = Math.max(0, Math.min(ZWaveMaxLevel, level));

        return Math.round((clamped * 100) / ZWaveMaxLevel);
    }

    private wireControllerEvents(): void {
        const controller = this.driver.controller;

        controller.on('inclusion started', () => {
            this.server.log.info({ tags: [ControllerName] }, `Inclusion started`);
        });

        controller.on('inclusion stopped', () => {
            this.pendingInclusionPin = undefined;
            this.server.log.info({ tags: [ControllerName] }, `Inclusion stopped`);
        });

        controller.on('inclusion failed', () => {
            this.pendingInclusionPin = undefined;
            this.server.log.error({ tags: [ControllerName] }, `Inclusion failed`);
        });

        controller.on('exclusion started', () => {
            this.server.log.info({ tags: [ControllerName] }, `Exclusion started`);
        });

        controller.on('exclusion stopped', () => {
            this.server.log.info({ tags: [ControllerName] }, `Exclusion stopped`);
        });

        controller.on('exclusion failed', () => {
            this.server.log.error({ tags: [ControllerName] }, `Exclusion failed`);
        });

        controller.on('node added', (node) => {
            this.server.log.info({ tags: [ControllerName] }, `Node ${node.id} added`);
            this.wireNodeEvents(node);
        });

        controller.on('node removed', (node) => {
            this.server.log.info({ tags: [ControllerName] }, `Node ${node.id} removed`);
        });

        controller.on('rebuild routes done', (result) => {
            this.lastRebuildResult = result;

            const summary = summarizeRebuildProgress(result, false);
            this.server.log.info({ tags: [ControllerName] }, `Route rebuild done: ${summary.done} ok, ${summary.failed} failed, ${summary.skipped} skipped (of ${summary.total})`);
        });
    }

    private wireNodeEvents(node: ZWaveNode): void {
        node.on('ready', (readyNode) => {
            this.server.log.info({ tags: [ControllerName] }, `Node ${readyNode.id} ready: ${readyNode.deviceConfig?.label ?? 'unknown device'}`);
        });

        node.on('dead', (deadNode) => {
            this.server.log.warn({ tags: [ControllerName] }, `Node ${deadNode.id} is dead`);
        });

        // The driver's cache of a switch's current value changed
        const onValue = (changedNode: ZWaveNode, args: { commandClass: number; property: string | number }): void => {
            if (args.property !== 'currentValue' || (args.commandClass !== CommandClasses['Binary Switch'] && args.commandClass !== CommandClasses['Multilevel Switch'])) {
                return;
            }

            this.tellDeviceState(changedNode);
        };

        node.on('value added', onValue);
        node.on('value updated', onValue);
    }

    private tellDeviceState(node: ZWaveNode): void {
        const info = this.describeNode(node);
        if (info.on === undefined) {
            return;
        }

        const event: IDeviceStateEvent = {
            nodeId: node.id,
            on: info.on,
            ...(info.level === undefined ? {} : { level: info.level })
        };

        const signature = JSON.stringify(event);
        if (this.lastDeviceStates.get(node.id) === signature) {
            return;
        }

        this.lastDeviceStates.set(node.id, signature);

        for (const listener of this.deviceStateListeners) {
            listener(event);
        }
    }
}
