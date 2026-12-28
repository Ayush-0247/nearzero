import { AppError } from "@nearzero/shared";
import { getRepository, type UsableProvider, usableProviders } from "../../git-providers/reads.ts";
import type { AgentContext } from "../context.ts";
import { matchByName, ResolveFailure } from "../resolve.ts";

/**
 * Which connected Git account an action uses (62.1). With several, the person is never told to
 * say which one: the account that can see the repository is found, and a listing reads them all.
 */

const label = (account: UsableProvider) => `${account.name} (${account.kindLabel})`;

/** The accounts this person can use now. None at all is an answer the model passes on. */
export async function readyAccounts(ctx: AgentContext): Promise<UsableProvider[]> {
  const ready = (await usableProviders(ctx.services, ctx.actor)).filter((item) => item.ready);
  if (ready.length === 0) {
    throw new ResolveFailure(
      "No Git provider is connected and ready. The person can connect one, or deploy a public repository from its link: deploy_repository shows them both.",
      [],
    );
  }
  return ready;
}

/** An account by its name here, or the name of the account it is connected as. */
export function namedAccount(
  accounts: readonly UsableProvider[],
  ref: string | null | undefined,
): UsableProvider | null {
  if (!ref?.trim()) return null;
  const match = matchByName(
    accounts.map((item) => ({ ...item, aliases: item.account ? [item.account] : [] })),
    ref,
  );
  return match.kind === "one" ? match.item : null;
}

/** The account to read this repository with: the one named, the only one, or one that sees it. */
export async function accountFor(
  ctx: AgentContext,
  ref: string | undefined,
  repository: string,
): Promise<UsableProvider> {
  const accounts = await readyAccounts(ctx);
  const named = namedAccount(accounts, ref);
  if (named) return named;
  if (accounts.length === 1) return accounts[0] as UsableProvider;
  const seen = await Promise.all(
    accounts.map(async (account) => {
      try {
        await getRepository(ctx.services, ctx.actor, account.id, repository);
        return true;
      } catch (error) {
        if (error instanceof AppError) return false;
        throw error;
      }
    }),
  );
  const found = accounts.find((_, index) => seen[index]);
  if (found) return found;
  throw new ResolveFailure(
    `None of the connected Git accounts can see ${repository}.`,
    accounts.map(label),
    false,
  );
}
