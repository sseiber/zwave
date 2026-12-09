import {
    FastifyInstance,
    FastifyPluginAsync
} from 'fastify';
import fp from 'fastify-plugin';
import { ServerResponse } from 'node:http';
import { IDeviceStateEvent } from '../models/index.js';
import { ServiceName as ZWaveServiceName } from '../services/zwave.js';

const RouteName = 'eventsRouter';

// The event name of a switch or dimmer that changed
const DeviceEventName = 'device';

// A comment line this often keeps the stream open through anything between
// the two ends that closes a silent connection, and lets a client that hears
// nothing for longer know the stream is dead
const KeepAliveIntervalMs = 20_000;

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface IEventsRouterOptions { }

// GET /events is a server-sent event stream (text/event-stream) of what
// changes on the network, so a client need not poll for it. One event today:
//
//   event: device
//   data: {"nodeId":12,"on":true,"level":60}
//
// sent when a switch or dimmer's on/off state or level changes, whatever
// changed it. The stream carries changes only: a client reads the current
// state with GET /devices when it connects.
const eventsRouterPlugin: FastifyPluginAsync<IEventsRouterOptions> = async (server: FastifyInstance, options: IEventsRouterOptions): Promise<void> => {
    server.log.info({ tags: [RouteName] }, `registering...`);

    // Fastify needs a promise-returning plugin so avvio knows when registration is
    // done; registering routes is synchronous, so there is nothing to await.
    // eslint-disable-next-line @typescript-eslint/require-await
    await server.register(async (serverRoute, _routeOptions) => {
        // An open stream would keep the server from closing: each is ended
        // when the service shuts down
        const streams = new Set<ServerResponse>();

        serverRoute.addHook('preClose', async () => {
            for (const stream of streams) {
                stream.end();
            }

            // eslint-disable-next-line unicorn/no-useless-promise-resolve-reject
            return Promise.resolve();
        });

        serverRoute.get('/events', (request, reply) => {
            // The reply is written here, piece by piece, for as long as the
            // client stays
            reply.hijack();

            const stream = reply.raw;
            stream.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive'
            });
            stream.write(': connected\n\n');
            streams.add(stream);

            const stopListening = serverRoute.zwaveService.onDeviceState((event: IDeviceStateEvent) => {
                stream.write(`event: ${DeviceEventName}\ndata: ${JSON.stringify(event)}\n\n`);
            });

            const keepAlive = setInterval(() => {
                stream.write(': keep-alive\n\n');
            }, KeepAliveIntervalMs);

            serverRoute.log.info({ tags: [RouteName] }, `Event stream opened by ${request.ip}`);

            request.raw.on('close', () => {
                clearInterval(keepAlive);
                stopListening();
                streams.delete(stream);

                serverRoute.log.info({ tags: [RouteName] }, `Event stream closed by ${request.ip}`);
            });
        });
    }, options);
};

export default fp(eventsRouterPlugin, {
    fastify: '5.x',
    name: RouteName,
    dependencies: [
        ZWaveServiceName
    ]
});
