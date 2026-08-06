import type { z } from "zod/v4";

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export const invalidRequestMessage =
  'Invalid request: expected an object with an "endpoint" string field, e.g. { endpoint: "<endpoint name>", payload: { ... } }';

export const endpoint = <TInput, TOutput, TAuth extends boolean>(def: {
  input: TInput;
  output: TOutput;
  authRequired: TAuth;
}) => def;

export type ApiDefinition = Record<
  string,
  { input: z.ZodTypeAny; output: z.ZodTypeAny; authRequired: boolean }
>;

type AuthenticatedHandler<User, Input, Output> = (
  user: User,
  payload: Input,
) => Promise<Output>;
type UnauthenticatedHandler<Input, Output> = (
  payload: Input,
) => Promise<Output>;

type HandlerFor<User, Input, Output, AuthRequired extends boolean> =
  AuthRequired extends true ? AuthenticatedHandler<User, Input, Output>
    : UnauthenticatedHandler<Input, Output>;

export type ApiImplementation<User, Def extends ApiDefinition> = {
  authenticate: (token: string) => Promise<User>;
  handlers: {
    [K in keyof Def]: HandlerFor<
      User,
      z.infer<Def[K]["input"]>,
      z.infer<Def[K]["output"]>,
      Def[K]["authRequired"]
    >;
  };
};

const augmentWithCallSite = <T>(
  context: string,
  callSite: Error,
  promise: Promise<T>,
): Promise<T> =>
  promise.catch((err: unknown) => {
    const original = err instanceof Error ? err : new Error(String(err));
    const augmented = new Error(`${context}: ${original.message}`, {
      cause: original,
    });
    augmented.stack = `${augmented.message}\n${
      callSite.stack?.split("\n").slice(1).join("\n") ?? ""
    }\n--- caused by ---\n${original.stack ?? original.message}`;
    return Promise.reject(augmented);
  });

export const httpCommunication =
  (serverUrl: string) => <T, O>(params: T): Promise<O> => {
    const callSite = new Error();
    return augmentWithCallSite(
      `httpCommunication(${serverUrl})`,
      callSite,
      (async () => {
        const response = await fetch(serverUrl, {
          method: "POST",
          body: JSON.stringify(params),
        });
        if (response.status === 200) return response.json() as Promise<O>;
        throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      })(),
    );
  };

export const apiClient = <EPs extends ApiDefinition>(
  communicateWithServer: <input, output>(input: input) => Promise<output>,
  _apiDefinition: EPs,
) =>
<E extends keyof EPs>(
  params: EPs[E] extends { authRequired: true }
    ? { endpoint: E; token: string; payload: z.infer<EPs[E]["input"]> }
    : { endpoint: E; payload: z.infer<EPs[E]["input"]> },
): Promise<z.infer<EPs[E]["output"]>> => {
  const callSite = new Error();
  return augmentWithCallSite(
    `apiClient[${String(params.endpoint)}]`,
    callSite,
    communicateWithServer<typeof params, z.infer<EPs[E]["output"]>>(params),
  );
};

export const apiHandler = async <
  User,
  Def extends ApiDefinition,
  Key extends keyof Def,
>(
  def: Def,
  impl: ApiImplementation<User, Def>,
  req: unknown,
): Promise<z.infer<Def[Key]["output"]>> => {
  if (
    typeof req !== "object" || req === null || !("endpoint" in req) ||
    typeof req.endpoint !== "string"
  ) {
    throw new ValidationError(invalidRequestMessage);
  }
  const endpointDef = def[req.endpoint];
  if (!endpointDef) {
    throw new ValidationError(
      `${String(req.endpoint)} is not a valid endpoint`,
    );
  }
  const parsed = endpointDef.input.safeParse(
    "payload" in req ? req.payload : {},
  );
  if (!parsed.success) {
    throw new ValidationError("Invalid input: " + parsed.error.message);
  }
  const data = parsed.data as z.infer<Def[Key]["input"]>;
  if (endpointDef.authRequired) {
    if (!("token" in req)) throw new ValidationError("Token required");
    if (typeof req.token !== "string") {
      throw new ValidationError("Token should be a string.");
    }
    const user = await impl.authenticate(req.token);
    return (impl.handlers[req.endpoint] as AuthenticatedHandler<
      User,
      z.infer<Def[Key]["input"]>,
      z.infer<Def[Key]["output"]>
    >)(user, data);
  } else {
    return (impl.handlers[req.endpoint] as UnauthenticatedHandler<
      z.infer<Def[Key]["input"]>,
      z.infer<Def[Key]["output"]>
    >)(data);
  }
};
