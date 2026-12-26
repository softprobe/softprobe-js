import UIKit

@main
final class Payment: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    let pay = UIButton(type: .system)
    let settings = UserDefaults.standard

    func application(_ app: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        let view = UIViewController()
        window.rootViewController = view
        view.view.backgroundColor = .systemBackground
        pay.frame = view.view.bounds.insetBy(dx: 30, dy: 120)
        view.view.addSubview(pay)
        pay.setTitle("Starting", for: .normal)
        pay.addTarget(self, action: #selector(submit), for: .touchUpInside)
        self.window = window
        window.makeKeyAndVisible()
        request(nil)
        return true
    }

    @objc func submit() { request(settings.string(forKey: "ENTRY") ?? "/pay") }

    func request(_ path: String?) {
        pay.isEnabled = false
        guard let origin = settings.string(forKey: "API_BASE_URL"), let url = URL(string: origin + (path ?? "/")) else { return }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        if path != nil {
            req.httpMethod = "POST"
            req.httpBody = Data(base64Encoded: settings.string(forKey: "PAYMENT") ?? "e30=")
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        URLSession.shared.dataTask(with: req) { data, response, _ in
            let code = (response as? HTTPURLResponse)?.statusCode
            let result = try? JSONSerialization.jsonObject(with: data ?? Data()) as? [String: Any]
            let outcome = result?["status"] as? Int
            var title = "Unavailable"
            if path == nil && code == 200 { title = "Pay" }
            if path != nil && (code == 400 || outcome == 402) { title = "Declined" }
            if outcome == 200 { title = "Approved" }
            let text = title
            DispatchQueue.main.async {
                self.pay.setTitle(text, for: .normal)
                self.pay.isEnabled = text == "Pay"
            }
        }.resume()
    }
}
