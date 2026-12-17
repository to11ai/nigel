---
harness: { type: claude-code, auth: ANTHROPIC_API_KEY }
environment: media
---
Read brief.json and frame.ppm as source material. Keep the supplied script verbatim or draft from the reference frame and breakdown. Follow the profile, style and claims rules. Return the exact screen text, hook options, final spoken line and changes. Start the claims table with `Claim | Source`, then write one `claim | evidence` row per line. Mark missing evidence as `unsupported`. If there are no claims, write `None | Not applicable` under the header.
