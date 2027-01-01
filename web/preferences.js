const booleanKeys = ['center', 'splitView', 'menuCollapsed', 'unreadOnly', 'reasoningSummaries'];
const widthKeys = ['width.sidebar', 'width.panel'];
const validId = value => typeof value === 'string' && value.length <= 256 && !/[\r\n]/.test(value);
const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);

function cleanMap(value, clean) {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).slice(0, 5000).filter(([key]) => validId(key))
    .map(([key, item]) => [key, clean(item)]).filter(([, item]) => item !== undefined));
}

export function validatePreferences(preferences) {
  const result = {};
  if (!isRecord(preferences)) return result;
  for (const key of booleanKeys) if (typeof preferences[key] === 'boolean') result[key] = preferences[key];
  for (const key of widthKeys) {
    if (Number.isInteger(preferences[key]) && preferences[key] >= 230 && preferences[key] <= 10000) result[key] = preferences[key];
  }
  if (['dark', 'light', 'system'].includes(preferences.theme)) result.theme = preferences.theme;
  if (Array.isArray(preferences.pins)) result.pins = preferences.pins.filter(validId).slice(0, 5000);
  if (isRecord(preferences.projectIcons)) result.projectIcons = cleanMap(preferences.projectIcons,
    value => Number.isInteger(value) && value >= 0 && value <= 100 ? value : undefined);
  if (isRecord(preferences.picker)) {
    const { provider, models, selected, effort } = preferences.picker;
    result.picker = {
      ...(validId(provider) && { provider }),
      models: cleanMap(models, value => Array.isArray(value) ? value.filter(validId).slice(0, 500) : undefined),
      selected: cleanMap(selected, value => validId(value) ? value : undefined),
      effort: cleanMap(effort, value => ['', 'low', 'medium', 'high', 'xhigh', 'max'].includes(value) ? value : undefined)
    };
  }
  return result;
}
