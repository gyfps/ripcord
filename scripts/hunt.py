"""Stop-hunt arithmetic on a Four.meme-style curve (constant product with a 1% fee).

A bot that can see stop-losses dumps the price to the stop line, the stops sell into the hole, and the bot
buys back to the starting price. Run: python3 scripts/hunt.py
"""


def hunt(mcap=50_000.0, supply=1e9, stop_below=0.15, stops_share=0.04, on_curve=0.6, fee=0.01):
    T = supply * on_curve  # tokens still on the curve
    Q = mcap * T / supply  # quote reserve (real + virtual) so that price = mcap / supply
    k, p0 = Q * T, Q / T
    stop_price = p0 * (1 - stop_below)

    # 1. the bot sells until the price reaches the stop line
    T1 = (k / stop_price) ** 0.5
    Q1 = k / T1
    dumped, dump_proceeds = T1 - T, (Q - Q1) * (1 - fee)

    # 2. the stops fire and sell into the hole
    V = supply * stops_share
    T2 = T1 + V
    Q2 = k / T2
    stops_proceeds = (Q1 - Q2) * (1 - fee)
    low = Q2 / T2

    # 3. the bot buys back to the starting price
    T3 = (k / p0) ** 0.5
    Q3 = k / T3
    rebuy_cost, rebought = (Q3 - Q2) / (1 - fee), T2 - T3

    profit = (rebought - dumped) * p0 + dump_proceeds - rebuy_cost
    print(f"${mcap:,.0f} memecoin, stops for {stops_share:.0%} of supply at {stop_below:.0%} below")
    print(f"  bot dumps {dumped / supply:.2%} of supply, stops sell {stops_share:.0%}, price bottoms {low / p0 - 1:.0%}")
    print(f"  bot buys back {rebought / supply:.2%}: ends with +{(rebought - dumped) / supply:.2%} of supply, profit ${profit:,.0f}")
    print(f"  stop sellers receive ${stops_proceeds:,.0f} for tokens worth ${V * p0:,.0f} before the attack")


if __name__ == "__main__":
    hunt()
    hunt(mcap=20_000)
    hunt(mcap=50_000, stop_below=0.10, stops_share=0.06)
