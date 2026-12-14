# REMOTE_URL_BLOCKED

The remote address is blocked.

Category: `upload`. HTTP 400. Retryable: false.

Loopback, private, link-local, multicast, cloud metadata, reserved, benchmarking, and documentation addresses are blocked, as are IPv6 transition addresses (IPv4-mapped, IPv4-compatible, NAT64, 6to4, Teredo) that embed one of them or are not routable. DNS answers are checked, and the connection uses a checked address. FILEVORA_REMOTE_ALLOW_PRIVATE=true allows private addresses on the URL you pass, not on a redirect; reserved and metadata addresses stay blocked.

- public_host: Use a public http or https URL. For a local server, set FILEVORA_REMOTE_ALLOW_PRIVATE=true. (`FILEVORA_REMOTE_ALLOW_PRIVATE=true`)

