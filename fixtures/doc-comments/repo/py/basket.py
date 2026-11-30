"""Baskets of prices."""
from warnings import deprecated


def total(prices):
    """Adds up the prices of a basket. Returns zero for an empty one.

    The prices usually come from a `Basket`.
    """
    return sum(prices)


class Basket:
    '''A basket of prices.'''

    def add(self, price):
        # A comment, not a docstring.
        self.items.append(price)

    @deprecated("use total")
    def sum(self):
        """Sums the basket."""
        return total(self.items)
