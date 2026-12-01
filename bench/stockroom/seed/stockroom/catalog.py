import json


class CatalogError(Exception):
    pass


def load_catalog(path):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        raise CatalogError(f"no catalog at {path}")
    except json.JSONDecodeError as e:
        raise CatalogError(f"catalog: {e.msg}")
    if not isinstance(data, dict):
        raise CatalogError("catalog must be an object")
    catalog = {}
    for sku, entry in data.items():
        if not isinstance(entry, dict):
            raise CatalogError(f"catalog: bad entry for {sku}")
        pack = entry.get("pack", 1)
        if not isinstance(pack, int) or isinstance(pack, bool) or pack < 1:
            raise CatalogError(f"catalog: bad pack size for {sku}")
        catalog[sku] = {"name": entry.get("name", sku), "pack": pack}
    return catalog
