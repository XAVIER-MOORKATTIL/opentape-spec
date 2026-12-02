module.exports = {
  branches: ["main"],
  plugins: [
    "@semantic-release/commit-analyzer",
    "@semantic-release/release-notes-generator",
    [
      "@semantic-release/npm",
      {
        npmPublish: Boolean(process.env.NODE_AUTH_TOKEN),
        pkgRoot: 'packages/cli',
      },
    ],
    "@semantic-release/github",
  ],
};
