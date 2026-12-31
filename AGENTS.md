# AGENTS.md: app-services

What our apps share to sign people up safely, count what gets used and try things out. [README.md](README.md) says what it does and how an app uses it.

- `server/` is the Worker half, `Sources/` the iPhone half, and `template/` the app somebody starts from.
- Nothing in the code names an app. What differs between apps is passed in.
- `template/` must meet [the sign-up standard](https://github.com/ourostack/.github/blob/main/agents/sign-up-protections.md) with nothing changed. CI starts an app from it and checks.
- **[Privacy notices and terms](https://github.com/ourostack/.github/blob/main/agents/privacy-and-terms.md).** Read it before you write or change a policy: lasting promises and kinds of data, short, and never more privacy than there is, so people rarely have to hear that it changed.
- No captchas or extra screens, and nobody is locked out because a check couldn't run.
- To release, bump `version` in `package.json` and the install lines in `template/package.json` and the README, then merge. CI tags it and attaches the package. Then update the apps that use it.
- Tests: `npm ci && npm test` for the server, `swift test` for the iPhone half.
- [Every PR merges within 30 minutes](https://github.com/ourostack/.github/blob/main/agents/prs-merge-within-30-minutes.md): open pull requests with `gh ouro-pr`.
