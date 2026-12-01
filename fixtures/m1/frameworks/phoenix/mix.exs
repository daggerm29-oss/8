defmodule Fx.MixProject do
  use Mix.Project
  def project, do: [app: :fx, version: "0.1.0", elixir: "~> 1.17", deps: deps()]
  defp deps, do: [{:phoenix, "~> 1.8"}, {:bandit, "~> 1.5"}]
end
