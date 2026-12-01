Rails.application.routes.draw { root to: proc { [200, {}, ['Hello rails']] } }
