export const VOICE_GROUPS = {
  'English · North America': ['gleam', 'meridian'],
  'English · Britain': ['halo', 'vesper'],
  'English · Australia': ['pearl', 'quartz', 'ripple'],
  'English · Ireland': ['willow', 'stone'],
  'English · India': ['aabha'],
  'English · Philippines': ['beacon'],
  'English · Southern U.S.': ['delta', 'cinder'],
  'Mandarin Chinese': ['bailin', 'tanyang'],
  'Spanish · Mexico': ['luciernaga', 'destello'],
  'Spanish · Spain': ['senda', 'lino'],
  'Spanish · Argentina': ['calandria', 'compas', 'hornero'],
  French: ['brise', 'sillage'],
  Japanese: ['harema', 'shida'],
  Korean: ['noeul', 'sandeul'],
  German: ['nuri', 'juni', 'flitz'],
  'Portuguese · Brazil': ['bossa', 'tempo'],
  'Arabic · Egypt': ['yomna', 'nader'],
  Hindi: ['nira'],
  Turkish: ['yaz', 'orkun'],
};

const DISPLAY_NAMES = {
  compas: 'Compás',
  luciernaga: 'Luciérnaga',
};

export const VALID_VOICES = new Set(['auto', 'marin', ...Object.values(VOICE_GROUPS).flat()]);

export function voiceLabel(id, preset = 'general') {
  if (id === 'auto') return preset === 'tutor' ? 'Auto (by language)' : 'Default (Marin)';
  return DISPLAY_NAMES[id] ?? id[0].toUpperCase() + id.slice(1);
}

export function populateVoiceSelect(select, preset = 'general') {
  if (!select?.options || !select.appendChild) return;
  const current = select.value || 'auto';
  select.innerHTML = '';
  select.append(new Option(voiceLabel('auto', preset), 'auto'), new Option('Marin', 'marin'));
  for (const [label, voices] of Object.entries(VOICE_GROUPS)) {
    const group = document.createElement('optgroup');
    group.label = label;
    for (const id of voices) group.append(new Option(voiceLabel(id, preset), id));
    select.appendChild(group);
  }
  select.value = VALID_VOICES.has(current) ? current : 'auto';
}
