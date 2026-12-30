function parsed(text) {
  try {
    return { value: JSON.parse(text) };
  } catch (error) {
    return { error };
  }
}

export function submittedJson(body) {
  const text = String(body ?? '');
  const fence = text.match(/```json\s*\n([\s\S]*?)```/i) ?? text.match(/```\s*\n([\s\S]*?)```/);
  const strict = (fence ? fence[1] : text).trim();
  const result = strict ? parsed(strict) : { missing: true };
  if ('value' in result) return result;
  const object = parsed(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  return 'value' in object ? object : result;
}
