Trace a failure through callers and cleanup. Try cancellation, a repeated action or a late write from a replaced attempt. Check which state and events survive each transaction and whether a retry can repeat an effect.

For risky instructions, trace what a reader could execute, overwrite or expose, including on a retry after partial failure. Check what they know before granting access or running the command. Reason from the evidence without running the instructions.
