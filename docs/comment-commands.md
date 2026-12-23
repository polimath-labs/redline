# Comment commands

Users can ask Redline for a review by starting a pull request comment with `/redline review`.

```mermaid
sequenceDiagram
  actor U as User
  participant W as Workflow filter
  participant R as resolve
  participant C as collect and review
  U->>W: comment "/redline review"
  W->>W: skip unrelated comments
  W->>R: start the job
  R->>R: check access, flags, pull request state
  alt declined
    R-->>U: 😕 reaction
  else accepted
    R-->>U: 👀 reaction
    R->>C: run the review
    C-->>U: review posts on the PR
  end
```

## Request a review in a comment

Comment commands are opt-in. To let users trigger reviews from pull request comments, add the `issue_comment` trigger, the job `if:` filter, and the shared concurrency group:

```yaml
name: redline

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, closed]
  issue_comment:
    types: [created]

permissions:
  contents: write
  pull-requests: write

jobs:
  review:
    # Unrelated comments skip the job, so they never start a runner or join the concurrency group.
    if: >-
      github.event_name == 'pull_request' ||
      (github.event.issue.pull_request &&
       startsWith(github.event.comment.body, '/redline review') &&
       contains(fromJSON('["OWNER", "MEMBER", "COLLABORATOR"]'), github.event.comment.author_association))
    # Automatic and requested reviews share one group per PR. A push cancels a running review; a request waits its turn.
    concurrency:
      group: redline-${{ github.event.pull_request.number || github.event.issue.number }}
      cancel-in-progress: ${{ github.event_name == 'pull_request' }}
    runs-on: ubuntu-latest
    steps:
      - uses: polimath-labs/redline@latest
        env:
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
        with:
          # Or write the model here, such as opencode-go/deepseek-v4.1-flash.
          model: ${{ vars.REDLINE_MODEL }}
```

Three things change from the starter workflow:

- `issue_comment` runs the workflow on new comments from the default branch.
- The `if:` filter skips unrelated comments before a runner starts.
- The concurrency group falls back to `github.event.issue.number`. `cancel-in-progress` stays false for comments, so a manual request waits for a running review.

These keys live in your workflow because Redline is a step action. A step can't set a job's `if:` or `concurrency:`. By the time a step runs, the runner has already started.

The `if:` is only a cheap pre-filter. `resolve` makes the real decisions:

| Check                                                           | Where it runs           |
| --------------------------------------------------------------- | ----------------------- |
| Comment starts with `/redline review`, flags valid              | `resolve`               |
| Commenter has write access, through the GitHub API              | `resolve`               |
| Commenter is a person, not a bot                                | `resolve`               |
| Comment is new and on an open, non-draft, non-fork pull request | `resolve`               |
| Unrelated comments skip before a runner starts                  | Workflow `if:`          |
| A new push cancels the running review                           | Workflow `concurrency:` |

### Comment commands

Start a pull request comment with `/redline review`:

```text
/redline review
/redline review Check the timeout handling again.
/redline review --full
/redline review --timeout=45
/redline review --full --timeout=60 Focus on the migration.
```

| Form | Behavior |
| --- | --- |
| `/redline review` | Reviews commits since the last posted review, or revisits the PR when there are no new commits. |
| `/redline review --full` | Ignores the last review checkpoint and reviews the whole PR against its base branch. |
| `/redline review --timeout=<1-60>` | Overrides the workflow `timeout` for this run, in minutes (1 to 60). Also accepts `--timeout <1-60>`. |
| `/redline review [instructions]` | Writes up to 4,000 characters of focus text to `/review/request.md`. Adds focus on top of team rules and never replaces them. |
| `/redline review --full --timeout=60 [instructions]` | Combines flags in any order with focus instructions. |

Redline checks the commenter's repository permission through the GitHub API. Only human accounts with write, maintain, or admin access can trigger a review. Redline reacts with 👀 when it accepts a command. It reacts with 😕 when it declines one, such as an unknown flag, an invalid `--timeout`, or a draft, closed or fork pull request. An invalid command stops the run. Redline ignores edited comments.
