# Plug-ins live in the repository and have an Effect interface

Every plug-in that nigel supports lives in the workspace of this repository: one of ours, one that a pull request added, or one in a fork or a local checkout. nigel loads no plug-in from a package or from a folder outside. A plug-in interface is therefore written with Effect, as all other code is: effects, streams, scopes and tagged errors. No type of an outside protocol, such as ACP, appears in one.

We chose this over an interface of promises, async iterables and plain data, which the design held until 2026-12-10. That form lets a plug-in come from a package, on any version of Effect or on none, because two copies of Effect share no fiber, no service and no schema. It costs a shell around every built-in plug-in and a wrapper on the side of the engine, and a typed error, a scope and an interrupt end at the boundary and are built again by hand. With every plug-in in one workspace, one lock file gives all of them one copy of Effect, and nobody is left whom the plain form serves.

We accept that nobody adds a plug-in to a deployment without a checkout of nigel, and that a new major version of Effect changes every plug-in. When plug-ins from packages are wanted, the plain form comes back as one function that turns a plain plug-in into the Effect interface.

The interfaces are in [Plug-ins](../design/plug-ins.md), and how the code uses Effect is in [Implementation](../design/implementation.md#how-the-code-uses-effect).
