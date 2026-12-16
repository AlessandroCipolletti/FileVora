# FOCUS_INVALID

The focus point must be two finite numbers from 0 to 1.

Category: `config`. HTTP 400. Retryable: false.

x and y are fractions of the image width and height. Values outside that range, or that are not finite numbers, are rejected. Nothing was saved.

- fix_point: Send { x, y } with both numbers finite and from 0 to 1, or null to clear the point.

