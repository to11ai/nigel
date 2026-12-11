# Effect is the programming model

nigel's code is written with Effect 4 instead of plain async/await, limited in 0.1 to its stable core. Typed errors, services and a test clock let the compiler and the tests catch mistakes that coding agents make, and we accept that every interface inside the engine takes its form from Effect. Plug-in interfaces are written with Effect as well ([why](0003-plug-ins-live-in-the-repository.md)).

How the code uses Effect is in [Implementation](../design/implementation.md#how-the-code-uses-effect).
