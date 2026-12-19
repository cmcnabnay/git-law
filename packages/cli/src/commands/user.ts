import { Command } from "commander";
import { generatePassword, usersRepo } from "@gitlaw/core";

export function registerUserCommands(userCmd: Command) {
  userCmd
    .command("create <username> <email>")
    .description("Create a sign-in account (people can also create their own from the web page)")
    .option("--name <displayName>", "the name shown on the site (default: the username)")
    .option("--password <password>", "the account's password (default: a random one is generated and printed)")
    .action((username: string, email: string, opts: { name?: string; password?: string }) => {
      const password = opts.password ?? generatePassword();
      try {
        const user = usersRepo.create({ username, email, password, displayName: opts.name });
        console.log(`Created account "${user.username}" <${user.email}>.`);
        if (!opts.password) {
          console.log(`\nPassword (shown once, not stored anywhere readable):\n  ${password}`);
        }
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  userCmd
    .command("list")
    .description("List accounts")
    .action(() => {
      const users = usersRepo.list();
      if (users.length === 0) {
        console.log("No accounts yet — create one with `gitlaw user create <username> <email>` or from the web page.");
        return;
      }
      for (const u of users) console.log(`${u.username}  ${u.display_name} <${u.email}>`);
    });

  userCmd
    .command("set-password <username>")
    .description("Reset an account's password")
    .option("--password <password>", "the new password (default: a random one is generated and printed)")
    .action((username: string, opts: { password?: string }) => {
      const user = usersRepo.findByUsername(username);
      if (!user) {
        console.error(`No account named "${username}"`);
        process.exitCode = 1;
        return;
      }
      const password = opts.password ?? generatePassword();
      try {
        usersRepo.setPassword(user.id, password);
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
        return;
      }
      console.log(`Password for "${user.username}" updated.`);
      if (!opts.password) console.log(`\nNew password (shown once):\n  ${password}`);
    });
}
