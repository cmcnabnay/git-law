#!/usr/bin/env -S npx tsx
import { Command } from "commander";
import { registerInit } from "./commands/init.js";
import { registerRepoCreate } from "./commands/repoCreate.js";
import { registerRepoList } from "./commands/repoList.js";
import { registerRepoDelete } from "./commands/repoDelete.js";
import { registerRepoSetOwner } from "./commands/repoSetOwner.js";
import { registerUserCommands } from "./commands/user.js";
import { registerServe } from "./commands/serve.js";
import { registerRepairHooks } from "./commands/repairHooks.js";

const program = new Command();
program.name("gitlaw").description("GitHub-style version control for contract documents");

const repoCmd = program.command("repo").description("Manage Git Law repos");
const userCmd = program.command("user").description("Manage sign-in accounts");

registerInit(program);
registerRepoCreate(repoCmd);
registerRepoList(repoCmd);
registerRepoDelete(repoCmd);
registerRepoSetOwner(repoCmd);
registerUserCommands(userCmd);
registerServe(program);
registerRepairHooks(program);

program.parse(process.argv);
