function globalTap(): void {}

@Entry
@Component
struct CallbackShapes {
  handleDrag(): void {}
  handleMouse(): void {}
  handleVisible(): void {}
  handleCanvasReady(): void {}
  handleSurfaceLoad(): void {}

  build() {
    Column() {
      Button('events')
        .onClick(globalTap)
        .onDragEnter(this.handleDrag)
        .onMouse(this.handleMouse)
        .onVisibleAreaChange([0, 1], this.handleVisible)
      Canvas(new CanvasRenderingContext2D())
        .onReady(() => this.handleCanvasReady())
      XComponent({ id: 'surface', type: 'surface' })
        .onLoad(() => this.handleSurfaceLoad())
    }
  }
}
