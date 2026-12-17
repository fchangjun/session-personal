"""Build the bundled four-state city/ZIP cascade from GeoNames (CC BY 4.0)."""
import hashlib
import io
import json
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import urlopen
from zipfile import ZipFile

source_url = "https://download.geonames.org/export/zip/US.zip"
state_names = {"OR": "Oregon", "DE": "Delaware", "MT": "Montana", "NH": "New Hampshire"}
with urlopen(source_url, timeout=30) as response:
    archive = response.read(5_000_001)
    last_modified = response.headers.get("Last-Modified")
if len(archive) > 5_000_000:
    raise ValueError("Unexpected postal archive size")
with ZipFile(io.BytesIO(archive)) as bundle:
    if bundle.getinfo("US.txt").file_size > 20_000_000:
        raise ValueError("Unexpected postal data size")
    lines = bundle.read("US.txt").decode("utf-8").splitlines()

regions = {code: {} for code in state_names}
for line in lines:
    fields = line.split("\t")
    if len(fields) < 5 or fields[0] != "US" or fields[4] not in regions:
        continue
    postal_code, city, state = fields[1], fields[2].strip(), fields[4]
    if len(postal_code) != 5 or not postal_code.isascii() or not postal_code.isdigit() or not city:
        raise ValueError("Invalid US postal record")
    regions[state].setdefault(city, set()).add(postal_code)
if any(len(cities) < 20 for cities in regions.values()):
    raise ValueError("Incomplete state dataset")
result = {
    "source": {
        "name": "GeoNames",
        "url": source_url,
        "attribution": "https://www.geonames.org/",
        "license": "CC BY 4.0",
        "licenseUrl": "https://creativecommons.org/licenses/by/4.0/",
        "retrievedAt": datetime.now(timezone.utc).isoformat(),
        "lastModified": last_modified,
        "sha256": hashlib.sha256(archive).hexdigest(),
        "modification": "US subset filtered to OR, DE, MT, NH, grouped by postal place name; coordinates omitted.",
    },
    "states": [
        {"code": code, "name": name, "cities": [
            {"name": city, "postalCodes": sorted(codes)}
            for city, codes in sorted(regions[code].items())
        ]}
        for code, name in state_names.items()
    ],
}
destination = Path(__file__).resolve().parents[1] / "public" / "us-billing-regions.json"
destination.write_text(json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n")
print(json.dumps({code: {"cities": len(cities), "postalCodes": len(set().union(*cities.values()))} for code, cities in regions.items()}))
