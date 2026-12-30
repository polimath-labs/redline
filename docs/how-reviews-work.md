# How reviews work

What a review contains, when Redline runs or skips one, and how to gate merges on it.

## Understand reviews

Each run posts one review comment from `github-actions[bot]`. The comment contains:

- A merge risk of `low`, `medium`, or `high`, and what to do before merging.
- A table of new findings, each paired with an inline comment on the added line and the smallest fix the evidence supports.
- Links to findings still open or fixed since the last review.
- A summary of what changed, what the reviewer checked, and any gaps it did not finish.
- A collapsed list of nitpicks, when there are any. They never affect the merge risk.

A clean pull request gets "Good to merge" and no findings. If GitHub rejects inline comments, Redline puts the findings in the review summary instead.

### Inline threads and rechecks

Each finding opens an inline review thread on the pull request. On later runs, Redline rechecks every unresolved thread it opened. Once the code fixes a finding, Redline marks it fixed, and resolves the thread automatically when the workflow has `contents: write`. Use `contents: read` if you prefer to resolve fixed threads yourself.

Resolve a thread yourself to dismiss a finding. Unresolved findings count toward the pull request's merge risk.

### When reviews run and skip

```mermaid
flowchart TD
  A[Pull request event] --> B{Draft, closed or fork?}
  B -->|yes| S[Skip]
  B -->|no| C{Earlier review posted?}
  C -->|no| F[Full review]
  C -->|yes| D{Base branch changed?}
  D -->|yes| F
  D -->|no| N{New commits?}
  N -->|no| S
  N -->|yes| R{Rebase or base merge?}
  R -->|no| I[Review new commits only]
  R -->|yes| P{Patch unchanged?}
  P -->|yes| S
  P -->|no| F
```

- **First review.** Redline reviews the full pull request diff against the merge base.
- **Later pushes.** Redline reviews only the commits added since its last posted review. The reviewer can still read any file in the repository.
- **Cancellation.** A new push or closing the pull request cancels an in-progress review. If the pull request changes head commit, turns into a draft, or closes while a review runs, Redline skips posting that result.
- **Checkpoints.** A review advances the checkpoint only after a complete review posts. Failed, cancelled, and `[incomplete]` runs leave their commits for the next run. After an incomplete run, the next run receives that review's summary so it can finish unread code without repeating completed checks.
- **No-op triggers.** After a complete review posts, reopening a pull request or re-running the job with no new commits does not start another review.
- **Rebases and base merges.** Redline stores a `git patch-id --stable` fingerprint in each posted review. If a rebase or base-branch merge leaves the normalized patch unchanged, Redline skips the automatic review. When the patch changes, or when the base branch changes, Redline runs a full review.
- **Stacked pull requests.** Redline inspects open pull requests linked by base and head branches. The reviewer receives the ordered stack so it knows which changes belong to this pull request and which sit in parent or child branches.
- **Skipped pull requests.** Redline skips draft, closed, and fork pull requests. A fork pull request could hide prompt injections that try to leak your API key.

### Limits

- Pull requests have no size limit. The reviewer maps the changed files, skims generated bulk, and prioritizes the riskiest code. If code that needed review goes unread before time runs out, the review is marked `[incomplete]`, lists what's left, and gets at least medium merge risk.
- Reviews stop at `timeout` minutes (`1` to `60`, `15` by default). Redline sends wrap-up and submit reminders before the cutoff (at 10 and 13 minutes for the default 15). If time runs out after work has started, Redline allows a 2-minute grace window to submit an `[incomplete]` review. Pass `--timeout=<1-60>` to `/redline review` to override the limit for one run.

## Gate merges with branch protection

Every review assigns one merge risk:

| Risk     | Headline                        | Meaning                                                                  |
| -------- | ------------------------------- | ------------------------------------------------------------------------ |
| `low`    | Good to merge                   | The review covered every change and found nothing high or medium.        |
| `medium` | Needs a decision before merging | A person should decide. Any medium finding or incomplete check lands here. |
| `high`   | Don't merge yet                 | A high finding, new or still open, needs fixing first.                   |

By default, a `high` risk fails the workflow run after the review posts. Set `fail_on` to change that threshold:

```yaml
        with:
          fail_on: medium
```

- `fail_on: high` fails on `high` risk.
- `fail_on: medium` fails on `medium` or `high` risk.
- `fail_on: never` posts the review and never fails the check.

To block merges on a failed review, add the `review` check from the `redline` workflow as a required status check in branch protection.
