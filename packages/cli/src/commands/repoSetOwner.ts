import { Command } from "commander";
import { reposRepo, usersRepo } from "@gitlaw/core";

export function registerRepoSetOwner(repoCmd: Command) {
  repoCmd
    .command("set-owner <repoIdOrName> <username>")
    .description("Give a repo to an account; only its owner can change settings, approve PRs or delete it")
    .action((repoIdOrName: string, username: string) => {
      const repo = reposRepo.get(repoIdOrName) ?? reposRepo.findByName(repoIdOrName);
      if (!repo) {
        console.error(`No repo found matching "${repoIdOrName}"`);
        process.exitCode = 1;
        return;
      }
      const user = usersRepo.findByUsername(username);
      if (!user) {
        console.error(`No account named "${username}" — create it first with \`gitlaw user create\`.`);
        process.exitCode = 1;
        return;
      }
      reposRepo.setOwner(repo.id, user.id);
      console.log(`"${repo.name}" now belongs to ${user.username}.`);
    });
}
