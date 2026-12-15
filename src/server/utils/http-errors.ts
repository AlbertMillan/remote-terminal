import type {
  FastifyInstance,
  FastifyReply,
  RawReplyDefaultExpression,
  RawRequestDefaultExpression,
  RawServerDefault,
  RouteGenericInterface,
  RouteHandlerMethod,
  RouteShorthandOptions,
} from 'fastify';

/**
 * The tail every route error mapper ends in: an error type the route knows
 * answers with its own status and message; anything else is a logged 500.
 * Routes with richer payloads (a 409's `conflict` flag, a revert's conflicting
 * files) handle those first and fall through to this.
 */

export interface StatusError extends Error {
  status: number;
}

interface Reply {
  status: (code: number) => { send: (body: unknown) => unknown };
}

interface ErrorLogger {
  error: (obj: object, msg: string) => void;
}

export function replyWithError(
  reply: Reply,
  error: unknown,
  opts: { known: (error: unknown) => error is StatusError; logger: ErrorLogger; message: string }
): unknown {
  if (opts.known(error)) return reply.status(error.status).send({ error: error.message });
  opts.logger.error({ error }, opts.message);
  return reply.status(500).send({ error: error instanceof Error ? error.message : 'Request failed' });
}

type Handler<R extends RouteGenericInterface> = RouteHandlerMethod<RawServerDefault, RawRequestDefaultExpression, RawReplyDefaultExpression, R>;
type Options<R extends RouteGenericInterface> = RouteShorthandOptions<RawServerDefault, RawRequestDefaultExpression, RawReplyDefaultExpression, R>;

interface GuardedRoute {
  <R extends RouteGenericInterface = RouteGenericInterface>(url: string, handler: Handler<R>): void;
  <R extends RouteGenericInterface = RouteGenericInterface>(url: string, opts: Options<R>, handler: Handler<R>): void;
}

/**
 * `app.get`/`post`/… whose handlers answer every throw through `send`, the route file's error
 * mapper, in place of a `try { … } catch (error) { return sendError(reply, error); }` in each.
 * Call it as `app.post` is called, route generic included: a generic wrapper around the handler
 * alone can't take that generic from the overloaded `app.post`, so `request` would be untyped.
 */
export function guardedRoutes(
  app: FastifyInstance,
  send: (reply: FastifyReply, error: unknown) => unknown
): Record<'get' | 'post' | 'put' | 'patch' | 'delete', GuardedRoute> {
  const wrap = (handler: Handler<RouteGenericInterface>): Handler<RouteGenericInterface> =>
    async function (this: FastifyInstance, request, reply) {
      try {
        return await handler.call(this, request, reply);
      } catch (error) {
        return send(reply, error);
      }
    };
  const method = (name: 'get' | 'post' | 'put' | 'patch' | 'delete'): GuardedRoute =>
    ((url: string, a: Options<RouteGenericInterface> | Handler<RouteGenericInterface>, b?: Handler<RouteGenericInterface>) =>
      void (b ? app[name](url, a as Options<RouteGenericInterface>, wrap(b)) : app[name](url, wrap(a as Handler<RouteGenericInterface>)))) as GuardedRoute;
  return { get: method('get'), post: method('post'), put: method('put'), patch: method('patch'), delete: method('delete') };
}
