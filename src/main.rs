use eframe::egui;
use hidapi::HidApi;

const VID: u16 = 0x3151;
const PID: u16 = 0x502D;

#[derive(Clone)]
struct HidInterfaceInfo {
    path: String,
    interface_number: i32,
    usage_page: u16,
    usage: u16,
}

struct X68App {
    interfaces: Vec<HidInterfaceInfo>,
    status: String,
}

impl X68App {
    fn scan_keyboard() -> (Vec<HidInterfaceInfo>, String) {
        match HidApi::new() {
            Ok(api) => {
                let found: Vec<HidInterfaceInfo> = api
                    .device_list()
                    .filter(|d| d.vendor_id() == VID && d.product_id() == PID)
                    .map(|d| HidInterfaceInfo {
                        path: d.path().to_string_lossy().into_owned(),
                        interface_number: d.interface_number(),
                        usage_page: d.usage_page(),
                        usage: d.usage(),
                    })
                    .collect();

                let msg = if found.is_empty() {
                    "Teclado no detectado. Comprueba el cable USB y la regla udev.".to_string()
                } else {
                    format!("Conectado: {} interfaces HID encontradas.", found.len())
                };
                (found, msg)
            }
            Err(e) => (vec![], format!("Error inicializando HidApi: {e}")),
        }
    }
}

impl eframe::App for X68App {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default().show(ctx, |ui| {
            ui.heading("Attack Shark X68 HE - Controlador");
            ui.add_space(8.0);
            ui.label(&self.status);

            if ui.button("Reescanear USB").clicked() {
                let (interfaces, status) = Self::scan_keyboard();
                self.interfaces = interfaces;
                self.status = status;
            }

            ui.separator();
            for iface in &self.interfaces {
                ui.group(|ui| {
                    ui.label(format!(
                        "Interfaz #{} | Usage Page: 0x{:04X} | Usage: 0x{:04X}",
                        iface.interface_number, iface.usage_page, iface.usage
                    ));
                    ui.monospace(&iface.path);
                });
            }
        });
    }
}

fn main() -> eframe::Result<()> {
    let (interfaces, status) = X68App::scan_keyboard();
    let options = eframe::NativeOptions::default();
    eframe::run_native(
        "X68 HE Customizer",
        options,
        Box::new(|_cc| Ok(Box::new(X68App { interfaces, status }))),
    )
}
