/**
 * ACCWeenieObject::GetObjectName @ 0x0058e6e0, the one name the end-of-retail client shows an object
 * by. GetObjectNameWide @ 0x0058ea80 / 0x0058eab0 wrap it, so every tooltip, title, list row and status
 * line that names an object goes through these steps:
 *
 *  1. NAME_APPROPRIATE (2) becomes NAME_PLURAL for a stack of 2 or more, else the singular name.
 *  2. NAME_PLURAL (1): pwd._plural_name when the server sent one (WeenieHeaderFlag.PluralName, e.g.
 *     "Vials of Berimphur Dye"); otherwise the singular name with "es" after a trailing 's', else "s"
 *     ("Pyreals": weenie 273 has no PluralName). (CACQualities::InqPluralNameString @ 0x0058f850 also
 *     gives a trailing 'x' "es"; this path tests only 's'.)
 *  3. BUG.item-material-name: pwd._material_type > 0 puts the material in front. The material's text is
 *     first removed from the name (PStringBase::replace @ 0x004050a0: strstr, so case-sensitive, every
 *     occurrence), the name is trimmed only if something was removed, then "%s %s" (.rdata 0x007e3fe0)
 *     of material and name: "Brass Salvage (60)", "Ivory Cestus". Two consequences, both retail's: a
 *     name that is only its material keeps the format's space ("Emerald "), and a plural that contains
 *     it loses its stem ("Emeralds" -> "Emerald s").
 *  4. A leading '+' is dropped from an object whose bitfield has HiddenAdmin (0x40).
 *
 * The stored `name` stays the server's raw text: loot rules, plugins, the agent API, searches and saved
 * settings match on it. Format at the point of display, from the object's own fields.
 *
 * The material comes only from the PublicWeenieDesc (WeenieHeaderFlag.MaterialType in a CreateObject,
 * UpdateObject or vendor ware): ACCWeenieObject::OnStatUpdated @ 0x0058df20 has no case for property 131.
 *
 * The 1999 client's (GetObjectName_Instance @ 0x004e04f0) does steps 1, 2 and 4 and has no material: its
 * PublicWeenieDesc carries none, so the 1999 codec (era1999/codecs/Objects1999.ts) never produces one
 * and this function gives 1999 its own name unchanged.
 */
import { inqMaterialName } from '../loot/MaterialTypes.js';

/** The PublicWeenieDesc fields GetObjectName reads. */
export interface ObjectNameSource {
  /** pwd._name, as the server sent it. */
  readonly name: string;
  readonly pluralName?: string;
  readonly stackSize?: number;
  /** pwd._material_type (undefined / 0 = none). */
  readonly materialType?: number;
  /** pwd._bitfield (ObjectDescriptionFlag). */
  readonly objectDescFlags?: number;
}

/** GetObjectName's NameType: NAME_SINGULAR (0), NAME_PLURAL (1), NAME_APPROPRIATE (2). */
export type ObjectNameType = 'singular' | 'plural' | 'appropriate';

/** ObjectDescriptionFlag.HiddenAdmin (ace-enums.ts). */
const HIDDEN_ADMIN = 0x40;

/** ACCWeenieObject::GetObjectName @ 0x0058e6e0 (see the file comment). */
export function getObjectName(o: ObjectNameSource, nameType: ObjectNameType = 'appropriate'): string {
  const plural = nameType === 'plural' || (nameType === 'appropriate' && (o.stackSize ?? 0) >= 2);
  const base = !plural ? o.name
    : o.pluralName ? o.pluralName
      : !o.name ? o.name : o.name.endsWith('s') ? `${o.name}es` : `${o.name}s`;
  if (!base) return base;
  const named = withMaterial(base, o.materialType);
  return named.startsWith('+') && ((o.objectDescFlags ?? 0) & HIDDEN_ADMIN) !== 0 ? named.slice(1) : named;
}

function withMaterial(name: string, materialType: number | undefined): string {
  // An id outside the DAT's table leaves the material text empty, and retail's replace() of an empty
  // string never ends (strstr matches at the same place for ever), so there is no retail text to match.
  const material = (materialType ?? 0) > 0 ? inqMaterialName(materialType!) : null;
  if (!material) return name;
  const rest = name.includes(material) ? name.split(material).join('').trim() : name;
  return `${material} ${rest}`;
}
