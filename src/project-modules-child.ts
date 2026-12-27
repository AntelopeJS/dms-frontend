import { CliError, getProcessUi, type Ui } from "@antelopejs/core/cli";
import {
  type ProjectFrontendModule,
  type ProjectModulesOptions,
  readProjectFrontendModules,
} from "./project-modules";

type MessageArgs = Parameters<Ui["message"]>;

/**
 * The process `dev` reads a project's frontend modules in, one per read. The
 * project's configuration and each module's `frontendModule` are loaded with
 * Node's module cache, so a second read in the same process would see the
 * files as they were at the first one: after the module store installs a
 * module, `dev` would rebuild the workspace without it. It receives the
 * `ProjectModulesOptions` as its first message and answers with this reply;
 * the messages the read reports are sent back for the CLI to print, not
 * printed here. It exits once the reply is sent: a module may have left a timer
 * or a connection open.
 */
export type ProjectModulesReply = { messages: MessageArgs[] } & (
  | { modules: ProjectFrontendModule[] }
  | { problem: CliError["problem"] }
  | { failure: string }
);

process.once("message", async (options: ProjectModulesOptions) => {
  const messages: MessageArgs[] = [];
  getProcessUi().message = (...args) => {
    messages.push(args);
  };
  let reply: ProjectModulesReply;
  try {
    reply = { messages, modules: await readProjectFrontendModules(options) };
  } catch (error) {
    reply =
      error instanceof CliError
        ? { messages, problem: error.problem }
        : {
            messages,
            failure:
              error instanceof Error
                ? (error.stack ?? error.message)
                : String(error),
          };
  }
  process.send?.(reply, () => process.exit());
});
