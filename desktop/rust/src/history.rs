use crate::vault::{Address, Book};
use serde::{Deserialize, Serialize};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

// Only the masked, verified matches for the current account live here. They
// are dropped on account change and never copied into the personal vault.
#[derive(Deserialize, Serialize)]
pub struct PreviousCard {
    id: String,
    brand: String,
    last4: String,
    expiry: String,
    billing: Address,
    pub subscriptions: Vec<Subscription>,
}

#[derive(Deserialize, Serialize)]
pub struct Subscription {
    at: u64,
    plan: String,
}

// The history window and JSON share a closed projection. Never serialize a
// Card, a worker response or a user-supplied WebView payload to a file.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    #[serde(skip)]
    card_id: String,
    pub email: String,
    pub plan: String,
    pub at: u64,
    pub source: &'static str,
    pub brand: String,
    pub last4: String,
    pub billing: Address,
}

pub fn records(book: Option<&Book>, email: Option<&str>, previous: &[PreviousCard]) -> Vec<Record> {
    let mut rows = Vec::new();
    if let Some(book) = book {
        for visit in &book.visits {
            if let Some(card) = book.cards.iter().find(|card| card.id == visit.card_id) {
                rows.push(Record {
                    email: visit.email.clone(),
                    card_id: card.id.clone(),
                    plan: visit.plan.clone(),
                    at: visit.at,
                    source: "prefill",
                    brand: card.brand.clone(),
                    last4: card.last4.clone(),
                    billing: card.billing.clone(),
                });
            }
        }
    }
    if let Some(email) = email {
        for card in previous
            .iter()
            .filter(|card| card.id.starts_with("legacy-"))
        {
            for entry in &card.subscriptions {
                rows.push(Record {
                    email: email.to_owned(),
                    card_id: card.id.clone(),
                    plan: entry.plan.clone(),
                    at: entry.at,
                    source: "subscription",
                    brand: card.brand.clone(),
                    last4: card.last4.clone(),
                    billing: card.billing.clone(),
                });
            }
        }
    }
    rows.sort_by_key(|row| std::cmp::Reverse(row.at));
    rows
}

pub fn document(rows: &[Record]) -> serde_json::Value {
    use serde_json::{json, Value};
    use std::collections::HashMap;

    // Group by the actual profile key. Two cards can share their last four
    // digits, and one card may have multiple saved billing profiles.
    let mut by_profile = HashMap::new();
    let mut profiles = Vec::<Value>::new();
    for row in rows {
        let key = (row.email.trim().to_lowercase(), &row.card_id);
        let index = *by_profile.entry(key).or_insert_with(|| {
            let last4 = if row.last4.len() == 4 && row.last4.bytes().all(|c| c.is_ascii_digit()) {
                row.last4.as_str()
            } else {
                ""
            };
            profiles.push(json!({
                "email": row.email,
                "card": { "brand": row.brand, "last4": last4 },
                "billing": row.billing,
                "history": [],
            }));
            profiles.len() - 1
        });
        let at = i64::try_from(row.at)
            .ok()
            .and_then(|seconds| OffsetDateTime::from_unix_timestamp(seconds).ok())
            .and_then(|date| date.format(&Rfc3339).ok());
        profiles[index]["history"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "type": row.source, "plan": row.plan, "at": at,
            }));
    }
    json!({ "version": 1, "profiles": profiles })
}
