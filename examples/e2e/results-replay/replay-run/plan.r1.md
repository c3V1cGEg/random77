# Replay: TC-01 order approval handoff

Scenario `sc_06wvdnqo` revision 2, recorded in run `r_1gi6neo8`. Approved scenario revisions are the plan of a replay.

Roles: requester (profile requester), approver (profile approver)

## setup — Setup

- s7: checkpoint [requester]
- s8: checkpoint [approver]

## TC-01 — Requester's order is approved by the approver

- s21: assert [requester]
- s22: assert [approver]
- s23: click [requester]
- s25: fill [requester]
- s26: fill [requester]
- s27: click [requester]
- s29: capture [requester]
- s30: assert [requester]
- s31: assert [requester]
- s32: assert [requester]
- s35: navigate [approver]
- s37: assert [approver]
- s38: click [approver]
- s39: assert [approver]
- s43: navigate [requester]
- s44: assert [requester]
