Rails.application.routes.draw do
  root "home#index"
  resources :orders, only: [:index, :show] do
    member do
      post :ship
    end
    collection { get :search }
    resources :items, except: %i[destroy new edit]
  end
  resource :profile, only: [:show, :update]
  namespace :admin do
    get "reports/:id", to: "reports#show"
    resources :users, only: :index
  end
  scope "/api/v1", module: "api" do
    get "ping" => "status#ping"
  end
  match "legacy", to: "orders#index", via: [:get, :post]
  get "up", to: redirect("/health")
  get "dynamic", to: "#{prefix}#show"
  draw(:extra)
  resources :ghosts, only: :index
end
