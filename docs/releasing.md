# Release Process

1. Update the version in `package.json` and `package-lock.json`.
2. Run `npm run release`.
3. Commit and push the version bump.
4. Create a tag matching `package.json` exactly.

The tag can use either format:

```bash
git tag 0.6.1
git push origin 0.6.1
```

GitHub Actions will run checks and tests, build the skill archive, create
`SHA256SUMS`, validate installation with `npx skills`, and publish a GitHub
Release. The GitHub Release title is the short tag version, such as `v0.6.1`,
so the version remains visible in the repository release list.

Release assets:

```text
wechatide-multi-instance-<version>.zip
wechatide-multi-instance-skill.zip
SHA256SUMS
```
