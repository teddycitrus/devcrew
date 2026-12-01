UNITS = ("each", "pack")


def to_each(qty, unit, pack):
    """Convert a quantity in the given unit to eaches."""
    if unit == "pack":
        return qty * pack
    return qty
