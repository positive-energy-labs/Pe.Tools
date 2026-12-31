import { spawnSync } from "node:child_process";
import { ProofError } from "./outcome.ts";
import { checkout } from "./prepare.ts";

const HARNESS = "ts/tests/proofs/";

export function harnessFor(installed: string, cwd = checkout) {
  const git = (...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });
  const said = (...args: string[]) => {
    const { status, stdout, stderr } = git(...args);
    if (status) throw new ProofError("infrastructure-error", `git ${args.join(" ")}: ${stderr}`);
    return stdout;
  };
  const head = said("rev-parse", "HEAD").trim();
  const refuse = (why: string) => {
    throw new ProofError(
      "infrastructure-error",
      `This checkout (${head}) cannot test the installed ${installed}: ${why}`,
    );
  };
  if (head === installed) return head;
  if (git("merge-base", "--is-ancestor", installed, head).status)
    refuse("the installed commit is not an ancestor.");
  const paths = said("diff", "--no-renames", "--name-only", "-z", installed, head).split("\0");
  const product = paths.filter((path) => path && !path.startsWith(HARNESS));
  if (product.length) refuse(`these changed outside ${HARNESS}: ${product.join(", ")}`);
  return head;
}
