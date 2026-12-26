# Convert a recording locally

The [video-converter project](../examples/video-converter/project.yaml) takes one trusted recording and produces `converted.mp4` in one action. It needs no agent, model login or external service. Use a short recording: both input and output must fit the [task file limits](design/implementation.md#default-numbers).

Use the [workspace versions of Node and pnpm](operations/dependencies.md) and run `pnpm install --frozen-lockfile` from the root of a trusted checkout. For the example and `pnpm check`, put `ffmpeg` and `ffprobe` on `PATH`. The Debian and Ubuntu `ffmpeg` package includes both. Use a build with libx264, AAC and MP4 support, plus lavfi, raw video and PCM for the content project and tests. See the [tool comparison](https://github.com/to11ai/nigel/issues/341#issuecomment-7779584039).

Start the [local API and runner](design/implementation.md#the-api-and-the-data-folder-in-01) from the repository root as a non-root user. Leave port 4646 free and choose a fresh data directory. If the one below already exists, use another path in both terminals. To return to an earlier task, use its directory again. **`--trusted-local` lets every project that uses that data directory run commands as your OS user**, with access to your files and credentials. Consent can persist across restarts. Use only trusted projects and media. Press Ctrl+C here after downloading to stop.

```sh
export NIGEL_DATA="$HOME/.nigel-video-converter"
env -i NIGEL_DATA="$NIGEL_DATA" PATH="$PATH" node packages/engine/bin/nigel.mjs up --trusted-local
```

Once you see `Ready`, open another terminal at the repository root with the same account. Set `NIGEL_DATA` to the same directory so the CLI can read the local API token.

```sh
export NIGEL_DATA="$HOME/.nigel-video-converter"
unset NIGEL_URL NIGEL_TOKEN
nigel() { node packages/engine/bin/nigel.mjs "$@"; }
```

If you’re [reviewing a local cut](content-factory.md), return to that example now. To convert a recording, replace `./recording.mov` with your file. Keep `recording` on the left of `=`.

```sh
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
