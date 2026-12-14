# Philo Module Exception, version 1.0

Additional permission under the GNU Affero General Public License, version 3,
section 7.

> **Status: draft, pending legal review.** The wording below has not yet been
> reviewed by counsel. Until this notice is removed, treat it as a proposal.

Philo is licensed under the GNU Affero General Public License, version 3 (the
"AGPL", see [`LICENSE`](LICENSE)). As additional permission under section 7 of
the AGPL, the copyright holders of Philo grant you the permissions below. This
exception adds permissions only; it takes away none of the rights the AGPL
gives you.

## 0. Definitions

**"The Program"** means Philo, as published by the Philo project together with
this exception.

**"Module Interface"** means an interface of the Program (an API, a set of
type definitions, a hook, an event, or a protocol) that is listed as a module
interface in [`docs/MODULE-INTERFACES.md`](docs/MODULE-INTERFACES.md) in the
version of the Program that you combine with a Module. An interface is a
Module Interface only if the Philo project listed it there; an interface
added or listed only in a modified version of the Program is not.

**"Module"** means a work that:

1. interacts with the Program only through one or more Module Interfaces;
2. contains no part of the Program, other than material from a Module
   Interface's own definitions (type declarations, constants, interface
   signatures) to the extent needed to use that interface; and
3. is not a modified version of the Program.

A Module may be loaded into the same process as the Program, linked with it
at run time, or run beside it.

**"Combined Work"** means a work made by combining the Program with one or
more Modules.

## 1. Modules need not be under the AGPL

You may create a Combined Work, and convey it or let users interact with it
remotely through a computer network, under terms of your choice for each
Module, without those Modules becoming subject to the AGPL, provided that:

1. the Program part of the Combined Work, including any modification you made
   to it, stays under the AGPL with this exception, and you comply with the
   AGPL for it, including section 13 (Remote Network Interaction) and the
   obligation to offer its Corresponding Source; and
2. you do not use a Module to do anything the AGPL would forbid you from doing
   to the Program itself, such as restricting a user's rights in the Program.

For a Combined Work, the "Corresponding Source" that the AGPL requires you to
offer is the Corresponding Source of the Program part only. It need not include
the source of any Module.

## 2. Changes to the Program stay under the AGPL

This exception covers Modules only. Any modification of the Program itself,
including a modification of a Module Interface, a new interface added to the
Program, or code moved out of the Program into a Module, is a modified version
of the Program and is covered by the AGPL alone.

## 3. Modified versions and removal

If you modify the Program, you may extend this exception to your modified
version, but you are not obliged to. If you do not wish to, delete this
exception from your version, as section 7 of the AGPL allows. Extending it to
your version does not make any interface you add a Module Interface.

## 4. Contributions

Contributions to the Program are made under the AGPL with this exception, as
described in [`CONTRIBUTING.md`](CONTRIBUTING.md).
