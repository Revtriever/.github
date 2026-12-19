# Epics and milestones

An epic ships as a `milestone/<slug>` branch: each card is a PR into it, and the branch reaches `main` in one PR, the only one the automatic review reads.

- **Every issue of the epic carries the GitHub milestone titled exactly `<slug>`** (branch `milestone/negociacao-assistida`, milestone `negociacao-assistida`: no prose, no accents), set at creation (`gh issue create --milestone "<slug>"`). It lets the reviewer load the whole epic in one call and judge the code against the decisions instead of against itself. The readable name of the epic lives in the PRD's title.
- **Planning writes three things in that milestone before the first line of code**: one `type: prd` issue (the problem, the solution and the decisions), one `type: feature` issue per card (a deliverable unit with acceptance criteria) and one `type: qa` issue (the handoff script, run when the milestone closes, `qa-run`). The QA script is written at planning time: written afterwards it describes what was built, not what was promised.
- **An epic that crosses repos uses the same slug in every repo** and keeps its PRD and QA issue in `revtriever-api` (`planning`).
- **Closing the milestone when the epic reaches `main` is a manual step, and it is how the cards get closed**: a card PR merges into the milestone branch, so no closing keyword fires.
