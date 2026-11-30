def rate(weight, zone, *extras, express=False, **options):
    """Price one parcel."""
    if weight <= 0 or zone is None:
        return 0
    elif express and weight < 5:
        price = 20
    else:
        price = 10
    for extra in extras:
        while price < 100:
            price += 1 if extra else 2
    match zone:
        case "eu":
            price *= 2
        case _:
            pass
    return price


class Courier:
    def __init__(self, name):
        self.name = name

    def deliver(self, parcel, /, *, signed):
        try:
            with open(parcel) as handle:
                return handle.read()
        except OSError:
            return None
