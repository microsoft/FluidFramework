---
"@fluidframework/container-loader": minor
"__section": fix
---
Disconnected containers are released without waiting for the noop timer

After a container processed an op, it kept an internal noop timer that ran for up to two seconds, even if the container disconnected, closed, or was disposed in the meantime.
That timer kept the container and its runtime in memory until it expired.
The timer is now cleared when the container disconnects, so a closed or disposed container can be released immediately.
Noop behavior is unchanged because no noop is sent for ops processed before a disconnect.
