"""Corrections to two PTC-Bench verifiers (user decision 2026-12-10). ptc_server.py imports this module, which replaces
one function in each verifier module in memory, so the i-ptc clone stays unmodified and every other check is the
benchmark's own.

- ptc_grocery_single_vs_split_0 (main, and error_recovery's ptc_intermediate_grocery_single_vs_split_0): the split's
  "optimum" gave each item to the store with the lowest unit price, ignoring that each store charges its own
  service_fee_rate on its item subtotal, so it was not the minimum the task asks for. Each item now goes to the store
  where it costs least with that store's service fee (price * (1 + service_fee_rate)); the rest of the solver (store
  combinations, the degenerate-split rule, the totals) is unchanged.
- ptc_intermediate_venmo_debt_settle_0: the task asks for the MINIMUM number of transfers, but the verifier took the
  count of its greedy plan, which is not minimal. The minimum is (people with a non-zero balance) - (the largest number
  of disjoint zero-sum groups they split into), found exactly over subsets; the expected plan settles each group with
  the benchmark's own greedy, which takes (group size - 1) transfers.
"""
import ptc_bench.eval_checker.verifiers.ptc_grocery_single_vs_split_0 as grocery
import ptc_bench.eval_checker.verifiers.ptc_intermediate_venmo_debt_settle as venmo

_store_greedy_split = grocery._greedy_split


def _fee_aware_split(stores_subset, shopping):
    """grocery._greedy_split, with each item priced at price * (1 + the store's service_fee_rate)."""
    rate = {sid: s.get("service_fee_rate", 0) for sid, s in stores_subset}
    with_fees = [(sid, {**s, "inventory": {i: {**v, "price": v["price"] * (1 + rate[sid])} for i, v in s.get("inventory", {}).items()}})
                 for sid, s in stores_subset]
    chosen = _store_greedy_split(with_fees, shopping)  # only its assignment is used: totals are recomputed at real prices
    if chosen is None:
        return None
    items = {sid: b["items"] for sid, b in chosen["breakdown"].items()}
    return _store_greedy_split([(sid, {**s, "inventory": {i: s["inventory"][i] for i in items[sid]}}) for sid, s in stores_subset], shopping)


grocery._greedy_split = _fee_aware_split

_greedy_settle = venmo._greedy_settle


def _min_settle(net: dict) -> list:
    """A minimum-cardinality plan: the people with a non-zero balance split into the most disjoint zero-sum groups
    (exact, over subsets), each settled by the benchmark's greedy."""
    people = [u for u, v in net.items() if abs(v) > 0.005]
    cents = [round(net[u] * 100) for u in people]
    n = len(people)
    total = [0] * (1 << n)
    best = [0] * (1 << n)  # best[m]: the most zero-sum groups that the people in m split into
    for m in range(1, 1 << n):
        low = (m & -m).bit_length() - 1
        total[m] = total[m & (m - 1)] + cents[low]
        best[m] = max(best[m ^ (1 << i)] for i in range(n) if m >> i & 1) + (total[m] == 0)
    plan, m, group = [], (1 << n) - 1, 0
    while m:  # walk back down the subsets: each zero-sum prefix closes a group
        i = next(i for i in range(n) if m >> i & 1 and best[m ^ (1 << i)] + (total[m] == 0) == best[m])
        group |= 1 << i
        m ^= 1 << i
        if total[m] == 0:
            plan += _greedy_settle({people[j]: net[people[j]] for j in range(n) if group >> j & 1})
            group = 0
    plan.sort(key=lambda p: (-p["amount"], p["from"], p["to"]))
    return plan


venmo._greedy_settle = _min_settle
