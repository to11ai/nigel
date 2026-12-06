# Skills

This folder holds skills for agents that read `.agents/skills/`, such as Amp and Codex.

Each skill folder is an unchanged copy from [mattpocock/skills](https://github.com/mattpocock/skills), version 1.3.1, commit `49dd158d1076134a641b33efb035946536778336`. The copy holds the 27 skills that `.claude-plugin/plugin.json` of that repository lists. Its licence is in `LICENSE.mattpocock-skills`.

Claude Code does not read this folder. It gets the same skills from the plugin that `.claude/settings.json` enables. Do not copy the skills into `.claude/skills/`, because Claude Code would then show each skill twice.

Why a copy: an Amp thread can run in an orb or on a shared runner. That environment has the repository. It does not have the plugins of a user's machine.

To update, replace the skill folders with the folders of a newer version, and change the version and the commit in this file. Do not edit a skill in place.
