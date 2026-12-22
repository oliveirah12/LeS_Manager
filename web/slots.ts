import { addQuantities, isQuantity, multiplyQuantities, quantity, sameQuantity } from './format';

/** What holds a printer. `plate` names the plate of an order with several, and `own` marks another plate of the document being edited. */
export type BusyPeriod = { number: number; plate?: number; own?: boolean; start: string; end: string };

/** How a period is named in a warning: an order, one of its plates, or a plate of this same document. */
export const periodName = (period: BusyPeriod) => period.own ? 'a placa ' + period.plate + ' deste documento'
  : 'a ordem #' + period.number + (period.plate ? ' (placa ' + period.plate + ')' : '');

const pad = (value: number) => String(value).padStart(2, '0');
const time = (value: string) => new Date(value).getTime();

export const localDay = (date: Date) => date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
/** The same text a datetime-local field holds, in the browser's time zone. */
export const localValue = (date: Date) => localDay(date) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());

/** Six full weeks from Sunday, so the calendar keeps its height from one month to the next. */
export function monthDays(year: number, month: number) {
  const offset = new Date(year, month, 1).getDay();
  return Array.from({ length: 42 }, (_, index) => new Date(year, month, 1 - offset + index));
}

/** Everything that holds the printer on a day, including prints that cross midnight. */
export function dayPeriods(day: Date, busy: BusyPeriod[]) {
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  const end = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime();
  return busy.filter(period => time(period.start) < end && start < time(period.end));
}

/** What blocks a start. Before the duration is known, the start itself still counts as one minute. */
export function clashingPeriods(value: string, minutes: number, busy: BusyPeriod[]) {
  const start = time(value);
  if (!Number.isFinite(start)) return [];
  const end = start + Math.max(minutes, 1) * 60000;
  return busy.filter(period => start < time(period.end) && time(period.start) < end);
}

/**
 * Plates: each plate of an order or a quote has its own printer, time, share of lost material, pieces and consumption.
 * A quote's plates are never scheduled. An order's plates are scheduled one by one from the list, so the form only keeps
 * the start a plate already had. These are the rules of the form; the panel lives in print-plates.tsx.
 */
export type PlateInputRow = {
  key: number; productId: string;
  /** `i:` and an input id, or `c:` and a recipe color id. */
  source: string; quantity: string;
  /** The brand an order already uses for a color line, kept while the color stays. */
  brandId?: string;
};
export type PrintPlate = {
  key: number; printerId: string; hours: string; minutes: string; lossPercent: string;
  /** Pieces typed for each product, by product id. A single plate prints every piece and ignores it. */
  items: Record<string, string>;
  /** What the plate consumes for each of its products, before its lost material. */
  inputs: PlateInputRow[];
  /** The start the plate already had in the order, kept as it was. Empty while pending. */
  start: string;
};
type SavedSlot = {
  printer: { id: string }; plannedStart?: string | null; minutes: number; lossPercent?: string; items: { productId: string; quantity: string }[];
  inputs?: { productId: string; inputId: string | null; colorInputId: string | null; quantity: string | null }[];
};
/** A product of the form the plates share out, with the quantity they must add up to. */
export type PlateProduct = { id: string; label: string; quantity: string };
/** What one piece of a product takes, as its recipe says. A line without quantity suggests nothing. */
export type PieceRecipe = { inputs: { inputId: string; quantity: string | null }[]; colors: { colorInputId: string; quantity: string | null }[] };

export const plateMinutes = (plate: PrintPlate) => Number(plate.hours || 0) * 60 + Number(plate.minutes || 0);
export const validMinutes = (minutes: number) => Number.isInteger(minutes) && minutes > 0;
export const blankPlate = (key: number, printerId = ''): PrintPlate => ({ key, printerId, hours: '', minutes: '', lossPercent: '', start: '', items: {}, inputs: [] });
export const timeFields = (minutes: number) => ({ hours: minutes >= 60 ? String(Math.floor(minutes / 60)) : '', minutes: minutes % 60 ? String(minutes % 60) : '' });
export const sourceOf = (row: { inputId?: string | null; colorInputId?: string | null }) => row.colorInputId ? 'c:' + row.colorInputId : 'i:' + row.inputId;

/** The plates saved in a document, or one empty plate for a new one. */
export function platesFrom(slots: SavedSlot[] | undefined): PrintPlate[] {
  if (!slots?.length) return [blankPlate(0)];
  return slots.map((slot, key) => ({
    key, printerId: slot.printer.id, items: Object.fromEntries(slot.items.map(item => [item.productId, item.quantity])), ...timeFields(slot.minutes),
    lossPercent: slot.lossPercent && Number(slot.lossPercent) > 0 ? slot.lossPercent : '', start: slot.plannedStart ?? '',
    inputs: (slot.inputs ?? []).map((row, index) => ({
      key: index, productId: row.productId, source: sourceOf(row), quantity: row.quantity ?? '', ...(row.colorInputId && row.inputId ? { brandId: row.inputId } : {}),
    })),
  }));
}

/** The pieces a plate prints, among the products still in the form. A single plate prints every piece. */
export const plateItems = (plate: PrintPlate, products: PlateProduct[], single = false) => single
  ? products.map(product => ({ productId: product.id, quantity: product.quantity.trim() }))
  : products.flatMap(product => (plate.items[product.id] ?? '').trim() ? [{ productId: product.id, quantity: plate.items[product.id].trim() }] : []);

/** What the recipe suggests a plate consumes for some pieces of a product: each line times the pieces. */
export function recipeRows(productId: string, pieces: string, recipe: PieceRecipe | undefined, firstKey: number): PlateInputRow[] {
  if (!recipe || !isQuantity(pieces)) return [];
  const lines = [
    ...recipe.inputs.map(row => ({ source: 'i:' + row.inputId, quantity: row.quantity })),
    ...recipe.colors.map(row => ({ source: 'c:' + row.colorInputId, quantity: row.quantity })),
  ];
  return lines.flatMap(line => {
    const total = line.quantity && isQuantity(line.quantity) && Number(line.quantity) > 0 ? multiplyQuantities(line.quantity, pieces) : null;
    return total ? [{ productId, source: line.source, quantity: total }] : [];
  }).map((row, index) => ({ key: firstKey + index, ...row }));
}

/** A product the plates print with what its recipe says one piece takes. */
export type RecipeProduct = PlateProduct & { recipe?: PieceRecipe };
/** Each plate with the recipe's consumption for the products it prints and nobody typed, as the hint of the panel promises. */
export const withRecipeRows = (plates: PrintPlate[], products: RecipeProduct[]) => plates.map(plate => {
  const missing = plateItems(plate, products, plates.length === 1).filter(item => !plate.inputs.some(row => row.productId === item.productId));
  return missing.reduce((current, item) => ({
    ...current, inputs: [...current.inputs, ...recipeRows(item.productId, item.quantity, products.find(product => product.id === item.productId)?.recipe,
      Math.max(-1, ...current.inputs.map(row => row.key)) + 1)],
  }), plate);
});

/** Each product whose plates do not add up to its quantity, with what they print so far. A single plate prints everything. */
export function unsharedPieces(plates: PrintPlate[], products: PlateProduct[]) {
  if (plates.length < 2) return [];
  return products.filter(product => isQuantity(product.quantity)).flatMap(product => {
    const typed = plates.map(plate => (plate.items[product.id] ?? '').trim()).filter(Boolean);
    const printed = typed.every(isQuantity) ? typed.reduce(addQuantities, '0') : null;
    return printed !== null && sameQuantity(printed, product.quantity) ? [] : [{ ...product, printed }];
  });
}

/**
 * What the API receives. With several plates, each one lists its pieces. `inputs` sends each plate's consumption (a quote
 * leaves it out without stock access, and keeps what it had); `starts` keeps the start each plate of an order already had.
 */
export function platesPayload(plates: PrintPlate[], products: PlateProduct[] = [], { inputs = true, starts = false } = {}) {
  const payload = plates.map((plate, index) => {
    const name = plates.length > 1 ? ' da placa ' + (index + 1) : '';
    if (!plate.printerId) throw new Error('Escolha a impressora' + name + '.');
    if (!validMinutes(plateMinutes(plate))) throw new Error('Informe o tempo de impressão' + name + ' em horas e minutos inteiros.');
    const loss = plate.lossPercent.trim().replace(',', '.') || '0';
    if (!/^\d{1,3}(\.\d{1,2})?$/.test(loss) || Number(loss) > 100) throw new Error('Informe a perda' + name + ' de 0 a 100%, com até 2 casas.');
    const items = plates.length > 1 ? plateItems(plate, products) : [];
    if (items.some(item => !isQuantity(item.quantity) || sameQuantity(item.quantity, '0'))) throw new Error('Informe as peças' + name + ' com números maiores que zero.');
    if (plates.length > 1 && products.length && !items.length) throw new Error('Informe as peças' + name + '.');
    const printed = plates.length > 1 ? items.map(item => item.productId) : products.map(product => product.id);
    // Consumption of a product that left the plate leaves with it.
    const rows = plate.inputs.filter(row => printed.includes(row.productId));
    if (inputs && rows.some(row => !row.source.slice(2))) throw new Error('Escolha o insumo ou a cor de cada consumo' + name + '.');
    if (inputs && rows.some(row => !isQuantity(row.quantity) || sameQuantity(row.quantity, '0'))) throw new Error('Informe o consumo' + name + ' com números maiores que zero.');
    return {
      printerId: plate.printerId, minutes: plateMinutes(plate), lossPercent: loss, items,
      ...(inputs ? { inputs: rows.map(row => ({
        productId: row.productId, quantity: row.quantity.trim().replace(',', '.'),
        ...(row.source.startsWith('c:') ? { colorInputId: row.source.slice(2), ...(row.brandId ? { inputId: row.brandId } : {}) } : { inputId: row.source.slice(2) }),
      })) } : {}),
      ...(starts ? { plannedStart: plate.start || null } : {}),
    };
  });
  const [missing] = unsharedPieces(plates, products);
  if (missing) throw new Error('As placas imprimem ' + quantity(missing.printed) + ' de ' + missing.label + ', mas a lista tem ' + quantity(missing.quantity) + '. Distribua todas as peças.');
  return payload;
}

/** The other plates of the same document on a printer, so the calendar shows them as busy too. */
export const siblingsOf = (plates: { key: number; printerId: string; start: string; minutes: number }[], key: number, printerId: string): BusyPeriod[] => plates
  .flatMap((plate, index) => plate.key !== key && plate.printerId === printerId && plate.start && validMinutes(plate.minutes) ? [{
    number: 0, plate: index + 1, own: true, start: new Date(plate.start).toISOString(),
    end: new Date(new Date(plate.start).getTime() + plate.minutes * 60000).toISOString(),
  }] : []);

/**
 * The plates that print one product, for the product's own line: the plate's name, its pieces of the product, whether it also
 * prints other products, and what it consumes for this product. A plate that mixes products shows under each of them.
 */
export function productPlates(plates: PrintPlate[], products: PlateProduct[], productId: string) {
  return plates.flatMap((plate, index) => {
    const items = plateItems(plate, products, plates.length === 1);
    const own = items.find(item => item.productId === productId);
    if (!own) return [];
    return [{
      key: plate.key, name: plates.length > 1 ? 'Placa ' + (index + 1) : 'Impressão', pieces: own.quantity, mixed: items.length > 1,
      inputs: plate.inputs.filter(row => row.productId === productId && row.quantity.trim()).map(row => ({ source: row.source, quantity: row.quantity.trim() })),
    }];
  });
}
