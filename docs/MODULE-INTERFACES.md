# Module interfaces

This file lists the interfaces of Philo that are **Module Interfaces** for the
[Philo Module Exception](../LICENSE-EXCEPTION.md). A work that talks to Philo
only through the interfaces listed here can be a Module, and a Module need not
be under the AGPL. Everything else in Philo, and every change to Philo itself,
stays under the AGPL.

Listing an interface here is a licensing commitment, not only an API one. An
interface is added by an accepted ADR that names it, its stability promise,
and the version it was first listed in. An interface is never removed from an
older version's list; a later version may stop listing it.

## Listed interfaces

None yet. The first module interfaces are still being designed; see
[ADR-0026](adr/0026-agpl-module-exception.md).

Philo's HTTP API, SDK, webhooks and MCP server are not listed here because they
need no exception: a program that only talks to a running Philo over the
network, as a separate program, is not a modified version of Philo under the
AGPL in the first place.
