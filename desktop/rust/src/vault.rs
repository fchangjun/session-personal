use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

// Deliberately closed schemas. A worker response, a token or CVC cannot be
// persisted by serializing an arbitrary UI/checkout request.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    pub protocol: String,
    #[serde(default = "automatic")]
    pub relay_mode: String,
    #[serde(default = "automatic")]
    pub dns_mode: String,
    pub width: u16,
    pub height: u16,
}
fn automatic() -> String {
    "auto".into()
}
impl Node {
    pub fn display(&self) -> Value {
        json!({"host":self.host, "port":self.port, "username":self.username,
            "protocol":self.protocol, "relayMode":self.relay_mode, "dnsMode":self.dns_mode,
            "width":self.width, "height":self.height, "hasPassword":!self.password.is_empty()})
    }
    pub fn same_endpoint(&self, other: &Self) -> bool {
        self.host == other.host
            && self.port == other.port
            && self.username == other.username
            && self.protocol == other.protocol
            && self.relay_mode == other.relay_mode
            && self.dns_mode == other.dns_mode
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Address {
    pub name: String,
    pub country: String,
    pub line1: String,
    pub line2: String,
    pub city: String,
    pub region: String,
    pub postal_code: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    pub id: String,
    pub card_number: String,
    pub brand: String,
    pub last4: String,
    pub expiry: String,
    pub billing: Address,
}
impl Card {
    pub fn display(&self) -> Value {
        json!({"id":self.id, "brand":self.brand, "last4":self.last4,
            "expiry":self.expiry, "billing":self.billing})
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Visit {
    pub email: String,
    pub card_id: String,
    pub plan: String,
    pub at: u64,
}

#[derive(Default, Clone, Serialize, Deserialize)]
pub struct Book {
    pub node: Option<Node>,
    pub cards: Vec<Card>,
    pub visits: Vec<Visit>,
}
impl Book {
    pub fn record(&mut self, email: String, plan: String, mut card: Card) {
        // Reusing the same card with a different registered address must not
        // silently replace another account's previous billing address.
        if let Some(old) = self
            .cards
            .iter()
            .find(|old| old.card_number == card.card_number && old.billing == card.billing)
        {
            card.id.clone_from(&old.id);
        }
        self.cards.retain(|c| c.id != card.id);
        let time = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        self.visits.insert(
            0,
            Visit {
                email,
                plan,
                at: time,
                card_id: card.id.clone(),
            },
        );
        self.visits.truncate(100);
        self.cards.insert(0, card);
    }
    pub fn remove(&mut self, id: &str) {
        self.visits.retain(|v| v.card_id != id);
        self.cards.retain(|c| c.id != id);
    }
    pub fn matching(&self, email: &str) -> Option<&Visit> {
        self.visits
            .iter()
            .find(|v| v.email.eq_ignore_ascii_case(email))
    }
    pub fn overview(&self) -> Value {
        json!({"cards":self.cards.iter().map(Card::display).collect::<Vec<_>>(),
            "history": self.visits})
    }
}

pub trait Storage {
    fn load(&self) -> Result<Book, ()>;
    fn save(&self, book: &Book) -> Result<(), ()>;
}

#[cfg(all(target_os = "macos", not(feature = "smoke")))]
pub struct Keychain;
#[cfg(all(target_os = "macos", not(feature = "smoke")))]
mod mac {
    use super::*;
    use security_framework::passwords::{
        delete_generic_password, get_generic_password, set_generic_password,
    };

    const SERVICE: &str = "local.session.personal";
    const ACCOUNT: &str = "saved-profiles-v1";
    const NOT_FOUND: i32 = -25300;
    impl Storage for Keychain {
        fn load(&self) -> Result<Book, ()> {
            match get_generic_password(SERVICE, ACCOUNT) {
                Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| ()),
                Err(e) if e.code() == NOT_FOUND => Ok(Book::default()),
                Err(_) => Err(()),
            }
        }
        fn save(&self, book: &Book) -> Result<(), ()> {
            if book.node.is_none() && book.cards.is_empty() && book.visits.is_empty() {
                return match delete_generic_password(SERVICE, ACCOUNT) {
                    Ok(_) => Ok(()),
                    Err(e) if e.code() == NOT_FOUND => Ok(()),
                    Err(_) => Err(()),
                };
            }
            let bytes = serde_json::to_vec(book).map_err(|_| ())?;
            set_generic_password(SERVICE, ACCOUNT, &bytes).map_err(|_| ())
        }
    }
}

#[cfg(any(test, feature = "smoke"))]
pub struct Memory;
#[cfg(any(test, feature = "smoke"))]
impl Storage for Memory {
    fn load(&self) -> Result<Book, ()> {
        Ok(Book::default())
    }
    fn save(&self, _: &Book) -> Result<(), ()> {
        Ok(())
    }
}
