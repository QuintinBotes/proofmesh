// The house wrapper over the message broker, declared in .proofmesh/clients.yaml.
export class Bus {
  async publish(topic: string, payload: unknown): Promise<void> {
    void topic
    void payload
  }
}
