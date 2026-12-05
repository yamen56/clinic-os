import type { ProductCategory, ProductUnit } from "./stock-units";
import { isSpecialty, type Specialty } from "./specialties";

/**
 * What a clinic of each kind usually keeps, for a clinic starting its stock
 * (0135). A list to untick from, not a catalogue: names as they are written on
 * the box in Jordan (English), counted in what one use takes, with the pack they
 * usually come in and a warning level to start from. Nothing goes on hand — the
 * clinic receives or counts what it really has.
 *
 * Every clinic gets the shelf every clinic has; its specialties add their own,
 * a medical centre's primary field first.
 */
export type StarterItem = {
  name: string;
  category: ProductCategory;
  unit: ProductUnit;
  packSize: number;
  lowStock: number | null;
};

const item = (name: string, category: ProductCategory, unit: ProductUnit, packSize: number, lowStock: number | null): StarterItem => ({
  name,
  category,
  unit,
  packSize,
  lowStock,
});

const EVERY_CLINIC: StarterItem[] = [
  item("Examination gloves", "consumables", "pair", 50, 20),
  item("Face masks", "consumables", "piece", 50, 20),
  item("Gauze swabs", "consumables", "piece", 100, 50),
  item("Alcohol swabs", "consumables", "piece", 100, 50),
  item("Disposable syringes 5 ml", "consumables", "piece", 100, 20),
  item("Couch roll", "consumables", "roll", 1, 2),
  item("Hand sanitiser", "consumables", "bottle", 1, 2),
  item("Surface disinfectant", "consumables", "bottle", 1, 1),
];

const BY_SPECIALTY: Record<Specialty, StarterItem[]> = {
  general: [
    item("IV cannula 22G", "consumables", "piece", 50, 20),
    item("IV giving set", "consumables", "piece", 25, 10),
    item("Normal saline 500 ml", "medicines", "bag", 20, 10),
    item("Diclofenac 75 mg ampoule", "medicines", "ampoule", 10, 5),
    item("Dexamethasone 8 mg ampoule", "medicines", "ampoule", 10, 5),
    item("Salbutamol nebuliser solution", "medicines", "ampoule", 20, 10),
    item("Glucose test strips", "consumables", "strip", 50, 25),
    item("Lancets", "consumables", "piece", 100, 25),
    item("Adhesive plasters", "consumables", "piece", 100, 30),
    item("Tongue depressors", "consumables", "piece", 100, 20),
  ],
  internal_medicine: [
    item("IV cannula 22G", "consumables", "piece", 50, 20),
    item("IV giving set", "consumables", "piece", 25, 10),
    item("Normal saline 500 ml", "medicines", "bag", 20, 10),
    item("Glucose test strips", "consumables", "strip", 50, 25),
    item("Lancets", "consumables", "piece", 100, 25),
    item("ECG electrodes", "consumables", "piece", 50, 50),
    item("ECG paper roll", "consumables", "roll", 1, 3),
    item("Urine test strips", "consumables", "strip", 100, 25),
    item("Ultrasound gel", "consumables", "bottle", 1, 2),
  ],
  dental: [
    item("Articaine 4% with adrenaline", "medicines", "carpule", 50, 20),
    item("Dental needles 30G short", "consumables", "piece", 100, 30),
    item("Composite resin A2", "materials", "syringe", 1, 3),
    item("Bonding agent", "materials", "bottle", 1, 1),
    item("Etching gel 37%", "materials", "syringe", 1, 2),
    item("Glass ionomer cement", "materials", "kit", 1, 1),
    item("Temporary filling material", "materials", "tube", 1, 1),
    item("Cotton rolls", "consumables", "piece", 500, 100),
    item("Saliva ejectors", "consumables", "piece", 100, 30),
    item("Patient bibs", "consumables", "piece", 125, 30),
    item("Alginate impression material", "materials", "bag", 1, 2),
    item("Endodontic files", "materials", "piece", 6, 6),
    item("Gutta-percha points", "materials", "piece", 120, 30),
    item("Paper points", "materials", "piece", 200, 50),
    item("Sutures 3-0", "materials", "piece", 12, 6),
    item("Sterilisation pouches", "consumables", "piece", 200, 50),
  ],
  dermatology: [
    item("Botulinum toxin 100u", "injectables", "u", 100, 100),
    item("Hyaluronic acid filler 1 ml", "injectables", "syringe", 1, 2),
    item("Topical anaesthetic cream", "medicines", "tube", 1, 2),
    item("Insulin syringes 1 ml", "consumables", "piece", 100, 30),
    item("Blunt cannula 25G", "consumables", "piece", 20, 10),
    item("Microneedling cartridges", "consumables", "piece", 10, 5),
    item("Chemical peel solution", "materials", "bottle", 1, 1),
    item("Biopsy punch 4 mm", "consumables", "piece", 20, 5),
    item("Sunscreen SPF 50", "retail", "tube", 1, 5),
    item("Moisturising cream", "retail", "tube", 1, 5),
  ],
  plastic_surgery: [
    item("Botulinum toxin 100u", "injectables", "u", 100, 100),
    item("Hyaluronic acid filler 1 ml", "injectables", "syringe", 1, 2),
    item("Lidocaine 2% ampoule", "medicines", "ampoule", 10, 5),
    item("Sutures 4-0 nylon", "materials", "piece", 12, 6),
    item("Sterile dressings", "consumables", "piece", 50, 20),
    item("Sterile surgical gloves", "consumables", "pair", 50, 20),
    item("Compression garments", "retail", "piece", 1, 2),
    item("Scar gel", "retail", "tube", 1, 3),
  ],
  ophthalmology: [
    item("Tropicamide eye drops", "medicines", "bottle", 1, 2),
    item("Proparacaine eye drops", "medicines", "bottle", 1, 2),
    item("Antibiotic eye drops", "medicines", "bottle", 1, 3),
    item("Fluorescein strips", "consumables", "strip", 100, 20),
    item("Tonometer tip covers", "consumables", "piece", 100, 20),
    item("Eye pads", "consumables", "piece", 50, 10),
    item("Lubricating eye drops", "retail", "bottle", 1, 5),
    item("Contact lens solution", "retail", "bottle", 1, 3),
  ],
  obgyn: [
    item("Ultrasound gel", "consumables", "bottle", 1, 2),
    item("Probe covers", "consumables", "piece", 100, 20),
    item("Disposable speculums", "consumables", "piece", 25, 10),
    item("Pap smear kits", "consumables", "kit", 50, 10),
    item("Pregnancy tests", "consumables", "strip", 25, 10),
    item("Urine test strips", "consumables", "strip", 100, 25),
    item("Lubricating gel", "consumables", "tube", 1, 2),
    item("Intrauterine devices", "materials", "piece", 1, 2),
  ],
  pediatrics: [
    item("Paracetamol syrup", "medicines", "bottle", 1, 3),
    item("Salbutamol nebuliser solution", "medicines", "ampoule", 20, 10),
    item("Nebuliser masks (child)", "consumables", "piece", 10, 5),
    item("Oral rehydration salts", "medicines", "sachet", 20, 10),
    item("Otoscope specula", "consumables", "piece", 100, 20),
    item("Tongue depressors", "consumables", "piece", 100, 20),
    item("Thermometer probe covers", "consumables", "piece", 100, 20),
    item("Adhesive plasters (children's)", "consumables", "piece", 100, 30),
  ],
  orthopedics: [
    item("Plaster of Paris bandage", "materials", "roll", 12, 6),
    item("Cast padding", "materials", "roll", 12, 6),
    item("Elastic bandage", "consumables", "roll", 10, 5),
    item("Triamcinolone 40 mg vial", "medicines", "vial", 1, 3),
    item("Lidocaine 2% ampoule", "medicines", "ampoule", 10, 5),
    item("Knee brace", "retail", "piece", 1, 2),
    item("Ultrasound gel", "consumables", "bottle", 1, 2),
  ],
  physiotherapy: [
    item("Ultrasound gel", "consumables", "bottle", 1, 2),
    item("TENS electrode pads", "consumables", "piece", 4, 8),
    item("Kinesiology tape", "consumables", "roll", 1, 3),
    item("Massage cream", "consumables", "bottle", 1, 2),
    item("Hot and cold packs", "consumables", "piece", 1, 2),
    item("Exercise bands", "retail", "piece", 1, 3),
    item("Elastic bandage", "consumables", "roll", 10, 5),
  ],
  ent: [
    item("Otoscope specula", "consumables", "piece", 100, 20),
    item("Tongue depressors", "consumables", "piece", 100, 20),
    item("Lidocaine spray", "medicines", "bottle", 1, 1),
    item("Nasal packing", "consumables", "piece", 10, 5),
    item("Silver nitrate sticks", "consumables", "piece", 100, 20),
    item("Ear wax softening drops", "retail", "bottle", 1, 3),
    item("Nasal decongestant spray", "medicines", "bottle", 1, 2),
  ],
  cardiology: [
    item("ECG electrodes", "consumables", "piece", 50, 50),
    item("ECG paper roll", "consumables", "roll", 1, 3),
    item("Holter electrodes", "consumables", "piece", 50, 30),
    item("Holter batteries", "consumables", "piece", 4, 4),
    item("Ultrasound gel", "consumables", "bottle", 1, 2),
  ],
  urology: [
    item("Urinary catheter 16Fr", "consumables", "piece", 10, 5),
    item("Urine drainage bags", "consumables", "bag", 10, 5),
    item("Lidocaine gel", "medicines", "tube", 1, 3),
    item("Urine containers", "consumables", "piece", 100, 25),
    item("Urine test strips", "consumables", "strip", 100, 25),
    item("Ultrasound gel", "consumables", "bottle", 1, 2),
    item("Probe covers", "consumables", "piece", 100, 20),
  ],
  nutrition: [
    item("Body composition printer paper", "consumables", "roll", 1, 2),
    item("Measuring tapes", "consumables", "piece", 1, 2),
    item("Meal replacement shakes", "retail", "sachet", 14, 14),
    item("Vitamin D supplement", "retail", "bottle", 1, 3),
  ],
  psychiatry: [],
};

/** The starter list for a clinic's specialties, each name once. */
export function starterFor(specialties: readonly string[]): StarterItem[] {
  const own = specialties.filter(isSpecialty).filter((s) => s !== "general");
  const lists = own.length ? own.map((s) => BY_SPECIALTY[s]) : [BY_SPECIALTY.general];
  const seen = new Set<string>();
  const out: StarterItem[] = [];
  for (const it of [...lists.flat(), ...EVERY_CLINIC]) {
    const k = it.name.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(it);
  }
  return out;
}
