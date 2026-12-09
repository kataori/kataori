import type { FormattedExecutionResult, GraphQLFormattedError } from "graphql";
import type { ProjectState } from "./project-events.js";

/** Share this per-project callback with the subscription, Query and Mutation responses. */
export function projectStateReceiver(
  id: number,
  render: (state: ProjectState) => void,
) {
  let version = 0;
  return (state: ProjectState) => {
    if (state.id === id && state.version > version) {
      version = state.version;
      render(state);
    }
  };
}

/** Browser SSE reconnects automatically; each new connection receives a fresh DB snapshot. */
export function watchProject(
  endpoint: URL,
  id: number,
  receive: (state: ProjectState) => void,
  onError: (message: string, errors: readonly GraphQLFormattedError[]) => void,
  open: (url: URL) => Pick<EventSource, "close" | "readyState" | "CLOSED"> & {
    addEventListener(type: string, listener: (event: Event) => void): void;
  } = (url: URL) => new EventSource(url, { withCredentials: true }),
) {
  const url = new URL(endpoint);
  url.searchParams.set(
    "query",
    "subscription($id:Int!){projectState(id:$id){id name version}}",
  );
  url.searchParams.set("variables", JSON.stringify({ id }));
  const source = open(url);
  let stopped = false;
  const close = () => {
    stopped = true;
    source.close();
  };
  source.addEventListener("next", (event) => {
    if (stopped || !("data" in event) || typeof event.data !== "string") return;
    const result: FormattedExecutionResult<{ projectState: ProjectState }> =
      JSON.parse(event.data);
    if (result.errors?.length) {
      close();
      onError(result.errors[0].message, result.errors);
    } else if (result.data) receive(result.data.projectState);
  });
  // This watch is long-lived. Allow EventSource to reopen after a server drains its streams.
  source.addEventListener("error", () => {
    if (!stopped && source.readyState === source.CLOSED) {
      close();
      onError("Project subscription closed", []);
    }
  });
  return close;
}
