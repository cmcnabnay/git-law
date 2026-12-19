import { Command } from "commander";
import { createRepo, loadConfig, repoCloneUrl, usersRepo } from "@gitlaw/core";

export function registerRepoCreate(repoCmd: Command) {
  repoCmd
    .command("create <name>")
    .description("Create a new Git Law repo (a bare git repo acting as the remote)")
    .option("--owner <username>", "the account that owns it (default: unowned until `gitlaw repo set-owner`)")
    .action((name: string, opts: { owner?: string }) => {
      let ownerId: string | null = null;
      if (opts.owner) {
        const owner = usersRepo.findByUsername(opts.owner);
        if (!owner) {
          console.error(`No account named "${opts.owner}"`);
          process.exitCode = 1;
          return;
        }
        ownerId = owner.id;
      }
      const repo = createRepo({ name, ownerId });
      const cloneUrl = repoCloneUrl(loadConfig(), repo.id);
      console.log(`Created repo "${repo.name}" (id: ${repo.id})`);
      console.log(`\nTo clone it:\n  git clone ${cloneUrl} ${repo.name}`);
    });
}
