# Convert a recording locally

The [video-converter project](../examples/video-converter/project.yaml) takes one trusted recording and produces `converted.mp4` in one action. It needs no agent, model login or external service. Use a short recording: both input and output must fit the [task file limits](design/implementation.md#default-numbers).

Use the [workspace versions of Node and pnpm](design/implementation.md#libraries) and run `pnpm install --frozen-lockfile` from the repository root. For the example and `pnpm check`, put `ffmpeg` and `ffprobe` on `PATH`. The Debian and Ubuntu `ffmpeg` package includes both. Use a build with libx264, AAC and MP4 support, plus lavfi, raw video and PCM for the tests. See the [tool comparison](https://github.com/to11ai/nigel/issues/341#issuecomment-7779584039).

This checkout does not expose `nigel up` yet. Start the [local API and runner](design/implementation.md#the-api-and-the-data-folder-in-01) from the repository root as a non-root user. **Trusted local execution lets every project run commands as your OS user**, including access to your files and credentials. Use only trusted projects and media. Use a dedicated data directory and leave port 4646 free.

```sh
export NIGEL_DATA="$HOME/.nigel-video-converter"
node --input-type=module -e '
import { once } from "node:events"
import { parseUp } from "./packages/engine/src/cli/commands.ts"
import { withLocalApi } from "./packages/engine/src/local/api.ts"
const io = { env: { NIGEL_DATA: process.env.NIGEL_DATA, PATH: process.env.PATH },
             stdout: console.log, stderr: console.error }
await withLocalApi(parseUp(["up", "--trusted-local"]), io, async ({ status }) => {
  if (status !== "ready") throw new Error(status)
  console.log("Ready. Press Enter here after downloading to stop.")
  await once(process.stdin, "data")
  process.stdin.pause()
})'
```

Once you see `Ready`, open another terminal at the repository root with the same account. The CLI reads the local API token automatically. Replace `./recording.mov` with your file. Keep `recording` on the left of `=`.

```sh
export NIGEL_DATA="$HOME/.nigel-video-converter"
unset NIGEL_URL NIGEL_TOKEN
nigel() { node packages/engine/bin/nigel.mjs "$@"; }
nigel apply examples/video-converter
nigel task create --project video-converter --title 'Convert recording' --file 'recording=./recording.mov'
```

Use the task id printed by `create` in place of `TASK_ID`. Wait for `finished`, then copy the cursor for `converted.mp4` from the verbose list. Choose a new destination for the download.

```sh
nigel task wait TASK_ID
nigel task files TASK_ID --verbose
nigel task download TASK_ID --cursor OUTPUT_CURSOR -o converted.mp4
ffprobe -v error -show_format -show_streams -of json converted.mp4
```

Expect H.264 video and AAC if the recording had audio. If the task needs a decision, inspect `nigel task tail TASK_ID --verbose`. A bad recording or a missing output cannot finish the task. Correct the input or definition and create a new task.
