/** @type {import('next').NextConfig} */
// The Hugging Face Space image (Dockerfile) builds with BUILD_TARGET=space and copies
// .next/standalone, which traces only the files the server actually requires. Any other
// build (Vercel, CI) keeps the default output so the existing deploy path is unchanged.
const isSpaceBuild = process.env.BUILD_TARGET === "space";

const nextConfig = {
  ...(isSpaceBuild ? { output: "standalone" } : {}),
  // pdf-parse (pdfjs) and mammoth resolve helper files, including pdf.worker.mjs, relative to
  // their own location in node_modules. Bundling them into .next/server/app/api/grade/route.js
  // breaks those paths at runtime: every PDF upload fails with "Setting up fake worker failed".
  // Keeping them external means they are required from node_modules, where their layout is intact.
  // Regression test: tests/grade-route-files.test.ts, and eval/run.mjs reports the parse rate per format.
  serverExternalPackages: ["pdf-parse", "mammoth", "@napi-rs/canvas", "@napi-rs/canvas-linux-x64-gnu"],
};

export default nextConfig;
