export const bulkDeposits = {
  selectMatchingDeposits:
    "{count, plural, one {Select all # matching deposit} other {Select all # matching deposits}}",
  selectMatchingExpenses:
    "{count, plural, one {Select all # matching expense payment} other {Select all # matching expense payments}}",
  selectionHelp: "Select expenses or deposits separately. Clear your selection to switch.",
  selected: "{count, plural, one {# deposit selected} other {# deposits selected}}",
  source: "Where did these deposits come from?",
  chooseSource: "Choose a source",
  director: "Director",
  chooseDirector: "Choose a director",
  review: "{count, plural, one {Review # deposit} other {Review # deposits}}",
  title:
    "{count, plural, one {Record # deposit for {companyName}?} other {Record # deposits for {companyName}?}}",
  effect:
    "Record each deposit as a separate director’s loan from you to {companyName}. The company will owe you the amounts below. These deposits are not income.",
  effectForParty:
    "Record each deposit as a separate director’s loan from {partyName} to {companyName}. The company will owe {partyName} the amounts below. These deposits are not income.",
  consent:
    "I confirm these deposits were my own advances to {companyName} and approve recording each as a director’s loan owed to me.",
  consentForParty:
    "I confirm these deposits were {partyName}’s advances to {companyName} and approve recording each as a director’s loan owed to {partyName}.",
  record: "{count, plural, one {Record # deposit} other {Record # deposits}}",
  payments: "Selected deposits ({count})",
  clear: "Clear selected deposits",
  recorded:
    "{count, plural, one {# deposit recorded as a director’s loan.} other {# deposits recorded as director’s loans.}}",
} as const;

export default bulkDeposits;
