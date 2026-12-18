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

/// Keep the previous launcher's cards.json intact. Only this version's profiles
/// go into personal-v2. Do not silently fall back to the current directory.
#[cfg_attr(feature = "smoke", allow(dead_code))]
pub fn data_root() -> Option<std::path::PathBuf> {
    std::env::home_dir()
        .filter(|p| p.is_absolute())
        .map(|p| p.join(".config/chatgpt-session-launcher"))
}

#[cfg(any(not(feature = "smoke"), test))]
mod local {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
    use std::{
        fs::{self, DirBuilder, File},
        io::{self, Read, Write},
        path::PathBuf,
    };
    const LIMIT: u64 = 8 * 1024 * 1024;

    pub struct LocalJson {
        dir: Option<PathBuf>,
    }

    impl LocalJson {
        pub fn new(root: Option<PathBuf>) -> Self {
            Self {
                dir: root.map(|root| root.join("personal-v2")),
            }
        }
        fn file(&self) -> io::Result<PathBuf> {
            let dir = self.dir.as_ref().ok_or(io::ErrorKind::NotFound)?;
            let mut make = DirBuilder::new();
            make.recursive(true);
            #[cfg(unix)]
            make.mode(0o700);
            make.create(dir)?;
            if !dir.symlink_metadata()?.is_dir() {
                return Err(io::ErrorKind::InvalidData.into());
            }
            #[cfg(unix)]
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
            Ok(dir.join("profiles.json"))
        }
        fn read(&self) -> io::Result<Book> {
            let path = self.file()?;
            let mut opts = File::options();
            opts.read(true);
            #[cfg(unix)]
            opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
            let file = match opts.open(&path) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Book::default()),
                result => result?,
            };
            let meta = file.metadata()?;
            if !meta.is_file() || meta.len() > LIMIT {
                return Err(io::ErrorKind::InvalidData.into());
            }
            #[cfg(unix)]
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
            let mut bytes = Vec::new();
            file.take(LIMIT + 1).read_to_end(&mut bytes)?;
            if bytes.len() as u64 > LIMIT {
                return Err(io::ErrorKind::InvalidData.into());
            }
            Ok(serde_json::from_slice(&bytes)?)
        }
        fn write(&self, book: &Book) -> io::Result<()> {
            let path = self.file()?;
            if book.node.is_none() && book.cards.is_empty() && book.visits.is_empty() {
                return match fs::remove_file(path) {
                    Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
                    result => result,
                };
            }
            let mut tmp = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
            #[cfg(unix)]
            tmp.as_file()
                .set_permissions(fs::Permissions::from_mode(0o600))?;
            serde_json::to_writer_pretty(&mut tmp, book)?;
            tmp.write_all(b"\n")?;
            if tmp.as_file().metadata()?.len() > LIMIT {
                return Err(io::ErrorKind::InvalidData.into());
            }
            tmp.as_file().sync_all()?;
            tmp.persist(path)?;
            Ok(())
        }
    }
    impl Storage for LocalJson {
        fn load(&self) -> Result<Book, ()> {
            self.read().map_err(|_| ())
        }
        fn save(&self, book: &Book) -> Result<(), ()> {
            self.write(book).map_err(|_| ())
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn private_round_trip_and_clear() {
            let temp = tempfile::tempdir().unwrap();
            let store = LocalJson::new(Some(temp.path().to_owned()));
            let mut book = store.load().unwrap();
            let path = store.file().unwrap();
            assert!(!path.exists());
            book.node=Some(serde_json::from_value(json!({"host":"example.org","username":"me","password":"fixture", "port":8080,"protocol":"http","width":1280,"height":800,"cvc":"never","token":"never"})).unwrap());
            store.save(&book).unwrap();
            assert_eq!(store.load().unwrap().node.unwrap().password, "fixture");
            assert!(!fs::read_to_string(&path).unwrap().contains("never"));
            #[cfg(unix)]
            {
                assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
                assert_eq!(
                    path.parent()
                        .unwrap()
                        .metadata()
                        .unwrap()
                        .permissions()
                        .mode()
                        & 0o777,
                    0o700
                );
            }
            store.save(&Book::default()).unwrap();
            assert!(!path.exists());
            fs::write(&path, "{invalid").unwrap();
            assert!(store.load().is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), "{invalid");
            #[cfg(unix)]
            {
                fs::remove_file(&path).unwrap();
                std::os::unix::fs::symlink(temp.path().join("other"), path).unwrap();
                assert!(store.load().is_err());
            }
        }
    }
}
#[cfg(not(feature = "smoke"))]
pub use local::LocalJson;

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
