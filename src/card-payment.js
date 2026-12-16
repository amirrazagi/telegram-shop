import { t } from "./i18n.js";
import { currencyLabel } from "./settings-schema.js";
import { esc, fmtPrice } from "./utils.js";

/** Build the buyer-facing card transfer details and native Telegram copy buttons. */
export function cardTransferDetails(settings, lang, amount) {
  const card = String(settings.payment_card || "").trim();
  const holder = String(settings.payment_card_holder || "").trim();
  const block = card
    ? `${t(lang, "order_payment_card_line", { card: esc(card) })}${holder ? t(lang, "wallet_holder_line", { holder: esc(holder) }) : ""}`
    : t(lang, "order_payment_card_missing");
  const copyButtons = card
    ? [[
        { text: t(lang, "copy_payment_amount_btn"), copy_text: { text: String(amount) } },
        { text: t(lang, "copy_payment_card_btn"), copy_text: { text: card } },
      ]]
    : [];
  const details = t(lang, "order_payment_details", {
    amount: fmtPrice(amount),
    currency: esc(currencyLabel(settings, lang)),
    card_block: block,
  });
  return { details, copyButtons };
}
