const LISTING_ITEM = /<li>(?:<span class="badge">[^<]*<\/span> )?<a href="l\/[\s\S]*?<\/li>/g;
const LISTING_LINK = /<a href="[^"]*\/l\/[^"]*">[^<]*<\/a>/g;

export function withoutListingText(html) {
  return html.replace(LISTING_ITEM, '').replace(LISTING_LINK, '');
}
