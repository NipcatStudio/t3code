export type RouteRequest = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

export function isValidBuilderRepo(repo: string | undefined): boolean;

export function probeBuilderRunners(options: {
  builderRepo: string | undefined;
  builderToken: string | undefined;
  requiredLabels?: ReadonlyArray<string> | undefined;
  request?: RouteRequest | undefined;
}): Promise<{ online: boolean; idle: { name: string; busy: boolean } | undefined }>;

export function dispatchPrivateBuild(options: {
  builderRepo: string | undefined;
  builderToken: string | undefined;
  payload: Record<string, unknown>;
  request?: RouteRequest | undefined;
}): Promise<{ ok: boolean; status: number }>;

export function routeMac(options: {
  forceCloud?: boolean | undefined;
  skipPrivateDispatch?: boolean | undefined;
  builderRepo: string | undefined;
  builderToken: string | undefined;
  requiredLabels?: ReadonlyArray<string> | undefined;
  dispatch?: Record<string, unknown> | undefined;
  request?: RouteRequest | undefined;
}): Promise<{
  route: "cloud" | "race" | "private_runner";
  reason: string;
  runnerName?: string;
  busy?: boolean;
}>;
