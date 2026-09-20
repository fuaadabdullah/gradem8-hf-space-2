import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * Deployment contract for the Hugging Face Docker Space.
 *
 * The Space mounts the container behind its own router: it forwards traffic to exactly one
 * container port (`app_port` in the README frontmatter) and runs the process as UID 1000.
 * Drift between those two declared numbers, or a Dockerfile that writes outside the traced
 * standalone output, produces a Space that builds green and then never answers a request.
 * These checks are text-level on purpose: none of them can run against the Hub from CI.
 */

const root = path.join(__dirname, "..");
const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
const dockerignore = readFileSync(path.join(root, ".dockerignore"), "utf8");
const readme = readFileSync(path.join(root, "README.md"), "utf8");
const nextConfig = readFileSync(path.join(root, "next.config.mjs"), "utf8");

function frontmatter(contents: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(contents);
  expect(match, "README.md must open with YAML frontmatter for the Space card").not.toBeNull();
  return match![1];
}

describe("Hugging Face Space deployment contract", () => {
  it("declares the Docker SDK and a numeric app_port", () => {
    const card = frontmatter(readme);
    expect(card).toMatch(/^sdk:\s*docker\s*$/m);
    expect(card).toMatch(/^app_port:\s*\d+\s*$/m);
  });

  it("keeps the Dockerfile listening on the port the Space routes to", () => {
    const declared = Number(/^app_port:\s*(\d+)\s*$/m.exec(frontmatter(readme))![1]);
    expect(dockerfile).toContain(`ENV PORT=${declared}`);
    expect(dockerfile).toMatch(new RegExp(`EXPOSE\\s+${declared}\\b`));
  });

  it("binds the standalone server to all interfaces", () => {
    // Without HOSTNAME=0.0.0.0 the standalone server binds loopback only, which the
    // Space router cannot reach: the build succeeds and the app is unreachable.
    expect(dockerfile).toMatch(/ENV HOSTNAME=0\.0\.0\.0/);
  });

  it("runs as the Space container user rather than root", () => {
    expect(dockerfile).toMatch(/uid 1000/);
    expect(dockerfile).toMatch(/^USER user\s*$/m);
  });

  it("copies only the traced standalone output and the static chunks", () => {
    expect(dockerfile).toContain("/app/.next/standalone");
    // `.next/static` is not part of the trace and must be copied explicitly, or every
    // CSS/JS chunk 404s while the HTML still renders.
    expect(dockerfile).toContain("/app/.next/static");
  });

  it("gates standalone output behind BUILD_TARGET so other deploys are untouched", () => {
    expect(nextConfig).toMatch(/output:\s*"standalone"/);
    expect(nextConfig).toMatch(/BUILD_TARGET/);
    expect(dockerfile).toMatch(/^ENV BUILD_TARGET=space\s*$/m);
  });

  it("keeps local secrets and build artifacts out of the image context", () => {
    for (const entry of ["node_modules", ".next", ".env.local", ".git"]) {
      expect(dockerignore).toMatch(new RegExp(`^${entry.replace(".", "\\.")}\\s*$`, "m"));
    }
  });
});

afterAll(() => {
  // No resources are held open; this keeps the file shape parallel with the route tests.
});
